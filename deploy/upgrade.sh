#!/usr/bin/env bash
# Ferry 安全升级脚本:在已部署 Ferry 的 Linux 服务器上执行,自动完成数据库备份、镜像准备、
# 原子更新 deploy/.env、重启容器并等待健康检查,启动失败时自动回滚回旧镜像。
#
# 用法(root,在 deploy 目录里):
#   sudo ./upgrade.sh                   # 自动查询 GitHub 最新正式版并升级
#   sudo ./upgrade.sh v2026.12.07.1     # 升级到指定版本
#   sudo ./upgrade.sh ferry:2026-12-07  # 升级到指定完整镜像(离线 docker load 场景)
#   sudo ./upgrade.sh v2026.12.07.1 --force  # 即便与当前镜像同名也强制重建
#
# 可选环境变量:
#   FERRY_IMAGE           直接指定完整目标镜像(未传位置参数时生效)
#   FERRY_IMAGE_REPO      默认镜像仓库前缀(默认 ghcr.io/tonycc/ferry)
#   UPDATE_CHECK_REPO     自动查询最新版本的 GitHub 仓库(默认 tonycc/ferry)
#   UPDATE_CHECK_API_URL  GitHub API 根地址(默认 https://api.github.com)
#   BACKUP_DIR            数据库备份目录(默认 <deploy目录>/backups)
#   UPGRADE_BACKUP_KEEP   升级前备份只留最近几份(默认 10);新的备份成功后才删更早的
#   SKIP_BACKUP=1         跳过升级前数据库备份(不推荐)
#   HEALTH_TIMEOUT        等待健康检查的最长秒数(默认 120)
set -euo pipefail

DEPLOY_DIR="${DEPLOY_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}"
ENV_FILE="$DEPLOY_DIR/.env"
FERRY_IMAGE_REPO="${FERRY_IMAGE_REPO:-ghcr.io/tonycc/ferry}"
UPDATE_CHECK_REPO="${UPDATE_CHECK_REPO:-tonycc/ferry}"
UPDATE_CHECK_API_URL="${UPDATE_CHECK_API_URL:-https://api.github.com}"
BACKUP_DIR="${BACKUP_DIR:-$DEPLOY_DIR/backups}"
UPGRADE_BACKUP_KEEP="${UPGRADE_BACKUP_KEEP:-10}"
HEALTH_TIMEOUT="${HEALTH_TIMEOUT:-120}"
HEALTH_POLL_INTERVAL="${HEALTH_POLL_INTERVAL:-3}"

step() { printf '\n==> %s\n' "$*"; }
fail() { echo "升级没有完成:$*" >&2; exit 1; }

# 写错了(0、负数、不是数字)时清理会出错,所以先检查
case "$UPGRADE_BACKUP_KEEP" in
  '' | *[!0-9]* | 0*) fail "UPGRADE_BACKUP_KEEP 要是不小于 1 的整数,现在是“$UPGRADE_BACKUP_KEEP”" ;;
esac

env_value() {
  sed -n "s/^$1=//p" "$ENV_FILE" | tail -1
}

valid_image_ref() {
  local ref="$1"
  [ -n "$ref" ] || return 1
  # 禁止空白、换行、引号与控制字符写入 .env
  [[ "$ref" =~ ^[A-Za-z0-9._/@:+-]+$ ]] || return 1
  return 0
}

# 比较两个正式版本号(vYYYY.MM.DD[.N] 或 vX.Y.Z):输出 1(a>b) / -1(a<b) / 0(a==b)
compare_versions() {
  awk -v a="$1" -v b="$2" '
    BEGIN {
      sub(/^v/, "", a); sub(/^v/, "", b);
      na = split(a, pa, "."); nb = split(b, pb, ".");
      n = (na > nb ? na : nb);
      for (i = 1; i <= n; i++) {
        va = (i <= na ? pa[i] + 0 : 0);
        vb = (i <= nb ? pb[i] + 0 : 0);
        if (va != vb) { print (va > vb ? 1 : -1); exit }
      }
      print 0;
    }
  '
}

# 从 GitHub tags/releases 接口解析最新正式 v* 版本号(2~4 段纯数字)
fetch_latest_version() {
  local api_base="${UPDATE_CHECK_API_URL%/}"
  local tags_json releases_json candidates best="" tag
  command -v curl >/dev/null 2>&1 || fail "缺少 curl,无法自动查询最新版本;请手动传入版本号"
  command -v jq >/dev/null 2>&1 || fail "缺少 jq,无法自动查询最新版本;请手动传入版本号"

  tags_json="$(curl -fsSL --max-time 10 -H "Accept: application/vnd.github+json" -H "User-Agent: ferry-upgrade" \
    "${api_base}/repos/${UPDATE_CHECK_REPO}/tags?per_page=30" 2>/dev/null || true)"
  releases_json="$(curl -fsSL --max-time 10 -H "Accept: application/vnd.github+json" -H "User-Agent: ferry-upgrade" \
    "${api_base}/repos/${UPDATE_CHECK_REPO}/releases?per_page=10" 2>/dev/null || true)"

  candidates="$(
    {
      if [ -n "$tags_json" ]; then
        printf '%s' "$tags_json" | jq -r 'if type=="array" then .[].name // empty else empty end' 2>/dev/null || true
      fi
      if [ -n "$releases_json" ]; then
        printf '%s' "$releases_json" | jq -r 'if type=="array" then .[] | select(.draft != true and .prerelease != true) | .tag_name // empty else empty end' 2>/dev/null || true
      fi
    } | sort -u
  )"

  while IFS= read -r tag; do
    [[ "$tag" =~ ^v?[0-9]+(\.[0-9]+){1,3}$ ]] || continue
    if [ -z "$best" ] || [ "$(compare_versions "$tag" "$best")" = 1 ]; then
      best="$tag"
    fi
  done <<< "$candidates"

  [ -n "$best" ] || fail "无法从 GitHub 获取最新正式版本(服务器离线时请先 docker load 并传入版本号,例如 sudo ./upgrade.sh v2026.12.07.1)"
  printf '%s' "$best"
}

resolve_target_image() {
  local arg="${1:-}"
  if [ -n "$arg" ]; then
    if [[ "$arg" == */* || "$arg" == *:* ]]; then
      printf '%s' "$arg"
    else
      printf '%s:%s' "$FERRY_IMAGE_REPO" "$arg"
    fi
    return
  fi
  if [ -n "${FERRY_IMAGE:-}" ]; then
    printf '%s' "$FERRY_IMAGE"
    return
  fi
  local latest
  latest="$(fetch_latest_version)"
  printf '%s:%s' "$FERRY_IMAGE_REPO" "$latest"
}

update_env_image() {
  local new_image="$1"
  (
    umask 077
    awk -v val="$new_image" '
      BEGIN { replaced = 0 }
      /^FERRY_IMAGE=/ { print "FERRY_IMAGE=" val; replaced = 1; next }
      { print }
      END { if (!replaced) print "FERRY_IMAGE=" val }
    ' "$ENV_FILE" >"$ENV_FILE.tmp" && mv "$ENV_FILE.tmp" "$ENV_FILE"
    chmod 600 "$ENV_FILE"
  )
}

check_prereqs() {
  if [ "${UPGRADE_SKIP_ROOT_CHECK:-0}" != 1 ]; then
    [ "$(id -u)" = 0 ] || fail "请用 root 运行(sudo ./upgrade.sh)"
  fi
  if [ "${UPGRADE_SKIP_OS_CHECK:-0}" != 1 ]; then
    [ "$(uname -s)" = Linux ] || fail "只支持 Linux 服务器"
  fi
  [ -f "$DEPLOY_DIR/docker-compose.yml" ] || fail "找不到 $DEPLOY_DIR/docker-compose.yml:请在 deploy 目录里运行"
  [ -f "$ENV_FILE" ] || fail "找不到 $ENV_FILE:请先完成首次部署"
  command -v docker >/dev/null 2>&1 || fail "找不到 docker 命令"
}

prepare_image() {
  local image="$1"
  step "准备目标镜像 $image"
  if docker image inspect "$image" >/dev/null 2>&1; then
    echo "本机已有镜像 $image,跳过拉取"
    return
  fi
  echo "正在拉取镜像 ${image}……"
  docker pull "$image" || fail "拉取镜像 $image 失败(离线服务器请先 docker load 后再运行本脚本)"
}

backup_database() {
  if [ "${SKIP_BACKUP:-0}" = 1 ]; then
    echo "已设置 SKIP_BACKUP=1,跳过数据库备份"
    return
  fi
  step "备份 Ferry 数据库"
  (umask 077 && mkdir -p "$BACKUP_DIR")
  local pg_cid
  pg_cid="$(cd "$DEPLOY_DIR" && docker compose ps -q postgres 2>/dev/null || true)"
  [ -n "$pg_cid" ] || fail "postgres 容器未运行,无法执行升级前备份"

  BACKUP_FILE="$BACKUP_DIR/ferry-$(date +%Y%m%d-%H%M%S).sql.gz"
  (
    umask 077
    set -o pipefail
    cd "$DEPLOY_DIR" && docker compose exec -T postgres pg_dump -U ferry -d ferry | gzip >"$BACKUP_FILE"
  ) || {
    rm -f "$BACKUP_FILE"
    fail "数据库备份失败,已中止升级"
  }
  [ -s "$BACKUP_FILE" ] || {
    rm -f "$BACKUP_FILE"
    fail "数据库备份文件为空,已中止升级"
  }
  echo "数据库已备份到 $BACKUP_FILE"
  prune_backups
}

# 升级前备份只留最近 UPGRADE_BACKUP_KEEP 份(含这次的)。只认本脚本生成的 ferry-<日期>-<时间>.sql.gz(文件名按时间排序),
# 目录里别的文件不动;只在新的备份成功后调用。这次的备份一定留下:服务器时钟曾经快过、
# 或者有从别处拷来的备份时,别的文件名可能比它还晚
prune_backups() {
  local old current
  current="$(basename "$BACKUP_FILE")"
  old="$(ls -1 "$BACKUP_DIR" | grep -E '^ferry-[0-9]{8}-[0-9]{6}\.sql\.gz$' | grep -vxF -- "$current" | LC_ALL=C sort -r | tail -n +"$UPGRADE_BACKUP_KEEP" || true)"
  [ -n "$old" ] || return 0
  printf '%s\n' "$old" | while IFS= read -r name; do rm -f -- "$BACKUP_DIR/$name"; done
  echo "已删掉更早的升级前备份,只留最近 $UPGRADE_BACKUP_KEEP 份"
}

wait_healthy() {
  local deadline=$(( $(date +%s) + HEALTH_TIMEOUT ))
  local cid status
  while [ "$(date +%s)" -le "$deadline" ]; do
    cid="$(cd "$DEPLOY_DIR" && docker compose ps -q ferry 2>/dev/null || true)"
    if [ -n "$cid" ]; then
      status="$(docker inspect -f '{{.State.Health.Status}}' "$cid" 2>/dev/null || true)"
      if [ "$status" = healthy ]; then
        return 0
      fi
    fi
    sleep "$HEALTH_POLL_INTERVAL"
  done
  return 1
}

rollback_image() {
  local old_image="$1"
  step "新版本启动失败,正在自动回滚到 $old_image"
  echo "---- 新版本日志(最近 60 行) ----"
  (cd "$DEPLOY_DIR" && docker compose logs --tail=60 ferry 2>&1 || true)
  echo "--------------------------------"
  update_env_image "$old_image"
  (cd "$DEPLOY_DIR" && docker compose up -d ferry) || true
  if wait_healthy; then
    echo "已回滚到旧镜像 $old_image 且服务恢复健康"
  else
    echo "警告:回滚后旧容器未在规定时间内恢复 healthy,请立即检查 docker compose logs ferry" >&2
  fi
  if [ -n "${BACKUP_FILE:-}" ]; then
    echo "提示:若新版本已执行过不可逆数据库迁移,请按 deploy/README.md 使用备份恢复:$BACKUP_FILE" >&2
  fi
}

main() {
  local arg="" force=0
  for token in "$@"; do
    case "$token" in
      --force) force=1 ;;
      -h|--help)
        echo "用法: sudo ./upgrade.sh [版本号或完整镜像名] [--force]"
        exit 0
        ;;
      -*) fail "未知参数: $token" ;;
      *)
        [ -z "$arg" ] || fail "只能指定一个目标版本或镜像"
        arg="$token"
        ;;
    esac
  done

  check_prereqs

  local old_image target_image
  old_image="$(env_value FERRY_IMAGE)"
  [ -n "$old_image" ] || fail "$ENV_FILE 中缺少 FERRY_IMAGE"

  target_image="$(resolve_target_image "$arg")"
  valid_image_ref "$target_image" || fail "非法的镜像名: $target_image"

  if [ "$target_image" = "$old_image" ] && [ "$force" != 1 ]; then
    echo "当前已运行目标镜像 $old_image,无需升级(如需强制重建请加 --force)"
    exit 0
  fi

  echo "准备将 Ferry 从 $old_image 升级到 $target_image"
  prepare_image "$target_image"

  BACKUP_FILE=""
  backup_database

  step "更新配置并重启 Ferry"
  update_env_image "$target_image"
  if ! (cd "$DEPLOY_DIR" && docker compose up -d ferry); then
    rollback_image "$old_image"
    fail "启动新版本容器失败,已回滚到 $old_image"
  fi

  echo "等待 Ferry 健康检查通过(最多 ${HEALTH_TIMEOUT} 秒)……"
  if ! wait_healthy; then
    rollback_image "$old_image"
    fail "新版本健康检查超时,已回滚到 $old_image"
  fi

  step "升级完成"
  echo "当前版本镜像:$target_image"
  if [ -n "$BACKUP_FILE" ]; then
    echo "升级前数据库备份:$BACKUP_FILE"
  fi
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then main "$@"; fi
