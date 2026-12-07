#!/usr/bin/env bash
# Ferry 一键安装入口(适合 git clone 仓库后直接执行):
#   git clone https://github.com/tonycc/ferry.git && cd ferry
#   bash scripts/install.sh
#
# 镜像策略(方式 A):
#   1. 优先尝试拉取 ghcr.io 预构建镜像(优先当前提交精确匹配的 v* 标签,否则取当前历史中最新的 v* 正式发布标签);
#   2. 若预构建镜像拉取失败(或仓库内没有 v* 标签),自动回退为使用当前仓库源码本地 docker build;
#   3. 也可通过环境变量显式覆盖:
#      - FERRY_IMAGE=ghcr.io/tonycc/ferry:v2026.12.02.1  指定固定镜像(默认拉不到则报错,设 FERRY_FALLBACK_BUILD=1 可回退构建)
#      - FERRY_BUILD_LOCAL=1                             跳过拉取,直接本地 docker build(适合部署未发版的 main 源码)
#      - FERRY_IMAGE_REPO=ghcr.io/tonycc/ferry         自定义镜像仓库前缀
#      - 其余 deploy/install.sh 支持的变量(DOKPLOY_VERSION、SKIP_FIREWALL、ALLOW_EGRESS_V4_CIDRS 等)均会透传
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT_PATH="$SCRIPT_DIR/$(basename "${BASH_SOURCE[0]}")"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
DEPLOY_DIR="$REPO_ROOT/deploy"
ENV_FILE="$DEPLOY_DIR/.env"
DEFAULT_IMAGE_REPO="ghcr.io/tonycc/ferry"

fail() {
  echo "安装没有完成:$*" >&2
  exit 1
}

check_repo() {
  [ "$(uname -s)" = Linux ] || fail "只支持 Linux 服务器"
  [ -f "$DEPLOY_DIR/install.sh" ] || fail "找不到 $DEPLOY_DIR/install.sh:请在 Ferry 仓库内运行"
  [ -f "$REPO_ROOT/Dockerfile" ] || fail "找不到 $REPO_ROOT/Dockerfile:请在 Ferry 仓库内运行"
}

escalate_if_needed() {
  if [ "$(id -u)" = 0 ]; then
    return
  fi
  command -v sudo >/dev/null || fail "请用 root 运行,或先安装 sudo"
  local env_args=()
  local var
  for var in \
    FERRY_IMAGE \
    FERRY_IMAGE_REPO \
    FERRY_LOCAL_IMAGE \
    FERRY_BUILD_LOCAL \
    FERRY_FALLBACK_BUILD \
    DOKPLOY_VERSION \
    DOKPLOY_ADMIN_EMAIL \
    DOKPLOY_PORT \
    TRAEFIK_BIND_ADDR \
    TRAEFIK_HTTP_PORT \
    TRAEFIK_HTTPS_PORT \
    ADVERTISE_ADDR \
    SKIP_FIREWALL \
    BLOCK_PRIVATE_EGRESS \
    ALLOW_EGRESS_V4_CIDRS \
    ALLOW_EGRESS_V6_CIDRS \
    ALLOW_HOST_PORTS \
    ALLOW_DNS_V4 \
    ALLOW_DNS_V6 \
    HTTP_PROXY \
    HTTPS_PROXY \
    NO_PROXY \
    http_proxy \
    https_proxy \
    no_proxy; do
    if [ -n "${!var+x}" ]; then
      env_args+=("$var=${!var}")
    fi
  done
  if [ ${#env_args[@]} -gt 0 ]; then
    exec sudo -- env "${env_args[@]}" bash "$SCRIPT_PATH" "$@"
  else
    exec sudo -- bash "$SCRIPT_PATH" "$@"
  fi
}

existing_env_image() {
  [ -f "$ENV_FILE" ] || return 0
  sed -n 's/^FERRY_IMAGE=//p' "$ENV_FILE" | tail -1
}

valid_docker_tag() {
  [[ "$1" =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$ ]]
}

repo_git() {
  git -c safe.directory="$REPO_ROOT" -C "$REPO_ROOT" "$@"
}

resolve_image_config() {
  local exact_tag="" latest_tag="" short_sha="" candidate_tag="" repo="" existing_image=""
  if command -v git >/dev/null 2>&1 && repo_git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    exact_tag="$(repo_git describe --tags --exact-match --match 'v*' 2>/dev/null || true)"
    latest_tag="$(repo_git describe --tags --abbrev=0 --match 'v*' 2>/dev/null || true)"
    short_sha="$(repo_git rev-parse --short=12 HEAD 2>/dev/null || true)"
  fi

  if [ -n "$exact_tag" ] && ! valid_docker_tag "$exact_tag"; then
    exact_tag=""
  fi
  if [ -n "$latest_tag" ] && ! valid_docker_tag "$latest_tag"; then
    latest_tag=""
  fi

  local default_local_tag="ferry:local"
  if [ -n "$exact_tag" ]; then
    default_local_tag="ferry:${exact_tag}"
  elif [ -n "$short_sha" ]; then
    default_local_tag="ferry:${short_sha}"
  fi

  FERRY_BUILD_CONTEXT="$REPO_ROOT"
  FERRY_LOCAL_IMAGE="${FERRY_LOCAL_IMAGE:-$default_local_tag}"

  if [ "${FERRY_BUILD_LOCAL:-0}" = 1 ]; then
    FERRY_IMAGE="${FERRY_IMAGE:-$FERRY_LOCAL_IMAGE}"
    FERRY_LOCAL_IMAGE="$FERRY_IMAGE"
    FERRY_FALLBACK_BUILD=0
  elif [ -n "${FERRY_IMAGE:-}" ]; then
    # 显式指定了镜像时默认不静默改成本地构建,避免版本不符;需要回退可设 FERRY_FALLBACK_BUILD=1
    FERRY_FALLBACK_BUILD="${FERRY_FALLBACK_BUILD:-0}"
  else
    existing_image="$(existing_env_image)"
    if [ -n "$existing_image" ]; then
      # 重复运行沿用 .env 里的镜像;如果镜像已被清理且拉不到,允许回退本地构建
      FERRY_FALLBACK_BUILD="${FERRY_FALLBACK_BUILD:-1}"
    else
      repo="${FERRY_IMAGE_REPO:-$DEFAULT_IMAGE_REPO}"
      if [ -n "$exact_tag" ]; then
        candidate_tag="$exact_tag"
      elif [ -n "$latest_tag" ]; then
        candidate_tag="$latest_tag"
      fi

      if [ -n "$candidate_tag" ]; then
        FERRY_IMAGE="${repo}:${candidate_tag}"
        FERRY_FALLBACK_BUILD="${FERRY_FALLBACK_BUILD:-1}"
      else
        # 仓库历史中没有可用的 v* 发布标签(如浅克隆),直接从当前源码本地构建
        FERRY_BUILD_LOCAL=1
        FERRY_IMAGE="$FERRY_LOCAL_IMAGE"
        FERRY_FALLBACK_BUILD=0
      fi
    fi
  fi

  export FERRY_BUILD_CONTEXT FERRY_LOCAL_IMAGE FERRY_FALLBACK_BUILD
  if [ -n "${FERRY_BUILD_LOCAL:-}" ]; then
    export FERRY_BUILD_LOCAL
  fi
  if [ -n "${FERRY_IMAGE:-}" ]; then
    export FERRY_IMAGE
  fi
}

main() {
  check_repo
  escalate_if_needed "$@"
  resolve_image_config
  exec bash "$DEPLOY_DIR/install.sh" "$@"
}

# 测试时 source 这个文件只取函数,不执行
if [ "${BASH_SOURCE[0]}" = "$0" ]; then main "$@"; fi
