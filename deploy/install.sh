#!/usr/bin/env bash
# Ferry 安装命令(docs/setup-wizard.md 阶段 4):在一台全新的 Linux 服务器上装好 Docker、Dokploy 和 Ferry,
# 最后打印设置向导的地址和设置码,剩下的(域名、证书、管理员)在浏览器里按向导做。
#
# 用法(root,在 deploy 目录里,和 docker-compose.yml 放在一起):
#   sudo FERRY_IMAGE=ferry:2026-11-26 ./install.sh
#
# 可选的环境变量:
#   FERRY_IMAGE        要运行的 Ferry 镜像(第一次必填;先 docker load 或能从镜像仓库拉到)。
#                      重复运行时可以不给,用 .env 里的;给了不同的就写进 .env,换成这个镜像
#   FERRY_BUILD_CONTEXT 源码仓库根目录(配合 scripts/install.sh 使用:拉镜像失败或 FERRY_BUILD_LOCAL=1 时本地构建)
#   FERRY_LOCAL_IMAGE  本地构建时使用的镜像标签(默认 ferry:local)
#   FERRY_FALLBACK_BUILD 设为 1 时,拉取 FERRY_IMAGE 失败自动回退为本地 docker build
#   FERRY_BUILD_LOCAL  设为 1 时,跳过拉取,直接本地 docker build
#   DOKPLOY_VERSION    Dokploy 版本,默认 v0.31.3(Ferry 是按这个版本验证的)
#   TRAEFIK_BIND_ADDR  Traefik 宿主机监听地址(默认空,绑定全部网卡;前置 Nginx 共存时可设 127.0.0.1)
#   TRAEFIK_HTTP_PORT  Traefik 宿主机 HTTP 映射端口(默认 80;前置 Nginx 共存时可设 18080)
#   TRAEFIK_HTTPS_PORT Traefik 宿主机 HTTPS 映射端口(默认 443;前置 Nginx 共存时可设 18443)
#   ADVERTISE_ADDR     Docker Swarm 用的本机地址,默认取默认路由的出口地址
#   SKIP_FIREWALL=1    不加防火墙规则(见下面 configure_firewall)
#   BLOCK_PRIVATE_EGRESS 设为 0 关闭对企业私网网段的容器出站拦截(默认 1 开启)
#   ALLOW_EGRESS_V4_CIDRS 允许容器访问的企业内网 IPv4 地址/网段(如内网 npm/镜像代理、Ferry 前置内网 SLB VIP)
#   ALLOW_EGRESS_V6_CIDRS 允许容器访问的企业内网 IPv6 地址/网段
#
# 不操作任何外部服务(阿里云 DNS、证书等),也不保存外部服务的凭据。可以重复运行:已经装好的部分会跳过,
# 已有的 .env 不会被覆盖。生成的密码和密钥只写进文件(chmod 600),不打印。
# 只在本机检查过语法和改配置文件的部分,**没有在真实的 Linux 服务器上从零跑过**。
set -euo pipefail

DOKPLOY_VERSION="${DOKPLOY_VERSION:-v0.31.3}"
TRAEFIK_BIND_ADDR="${TRAEFIK_BIND_ADDR:-}"
TRAEFIK_HTTP_PORT="${TRAEFIK_HTTP_PORT:-80}"
TRAEFIK_HTTPS_PORT="${TRAEFIK_HTTPS_PORT:-443}"
POSTGRES_IMAGE="postgres:16"
TRAEFIK_IMAGE="traefik:v3.7.16"
DOKPLOY_URL="http://127.0.0.1:3000"
TRAEFIK_YML="/etc/dokploy/traefik/traefik.yml"
DEPLOY_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="$DEPLOY_DIR/.env"
# Dokploy 管理员的登录信息(网页 http://服务器IP:3000 用)
DOKPLOY_LOGIN_FILE="$DEPLOY_DIR/dokploy-admin.txt"

step() { printf '\n== %s\n' "$*"; }
fail() {
  echo "安装没有完成:$*" >&2
  exit 1
}

valid_port() {
  [[ "$1" =~ ^[0-9]+$ ]] && [ "$1" -ge 1 ] && [ "$1" -le 65535 ]
}

validate_traefik_ports() {
  valid_port "$TRAEFIK_HTTP_PORT" || fail "TRAEFIK_HTTP_PORT 必须是 1~65535 的端口号:$TRAEFIK_HTTP_PORT"
  valid_port "$TRAEFIK_HTTPS_PORT" || fail "TRAEFIK_HTTPS_PORT 必须是 1~65535 的端口号:$TRAEFIK_HTTPS_PORT"
  [ "$TRAEFIK_HTTP_PORT" != "$TRAEFIK_HTTPS_PORT" ] || fail "TRAEFIK_HTTP_PORT 和 TRAEFIK_HTTPS_PORT 不能相同($TRAEFIK_HTTP_PORT)"
  if [ -n "$TRAEFIK_BIND_ADDR" ]; then
    [[ "$TRAEFIK_BIND_ADDR" =~ ^[0-9A-Fa-f.:]+$ ]] || fail "TRAEFIK_BIND_ADDR 必须是合法的 IP 地址:$TRAEFIK_BIND_ADDR"
  fi
}

traefik_bind_prefix() {
  if [ -z "$TRAEFIK_BIND_ADDR" ]; then
    return 0
  fi
  if [[ "$TRAEFIK_BIND_ADDR" == *:* ]]; then
    printf '[%s]:' "$TRAEFIK_BIND_ADDR"
  else
    printf '%s:' "$TRAEFIK_BIND_ADDR"
  fi
}

check_system() {
  step "检查系统"
  [ "$(id -u)" = 0 ] || fail "请用 root 运行(sudo)"
  [ "$(uname -s)" = Linux ] || fail "只支持 Linux 服务器"
  [ -f "$DEPLOY_DIR/docker-compose.yml" ] || fail "找不到 $DEPLOY_DIR/docker-compose.yml:请在 deploy 目录里运行"
  validate_traefik_ports
  # 第一次运行要给镜像(或指定本地构建);重复运行时 .env 里已有,给了新的就换成新的(升级)
  if [ "${FERRY_BUILD_LOCAL:-0}" = 1 ]; then
    [ -n "${FERRY_BUILD_CONTEXT:-}" ] && [ -f "$FERRY_BUILD_CONTEXT/Dockerfile" ] ||
      fail "FERRY_BUILD_LOCAL=1 需要设置包含 Dockerfile 的 FERRY_BUILD_CONTEXT"
  else
    [ -n "${FERRY_IMAGE:-}" ] || { [ -f "$ENV_FILE" ] && [ -n "$(env_value FERRY_IMAGE)" ]; } ||
      fail "请设置 FERRY_IMAGE(如 FERRY_IMAGE=ferry:2026-11-26 ./install.sh)"
  fi
  local missing=()
  for tool in curl openssl jq; do command -v "$tool" >/dev/null || missing+=("$tool"); done
  if [ ${#missing[@]} -gt 0 ]; then
    if command -v apt-get >/dev/null; then
      apt-get update -qq && apt-get install -y -qq "${missing[@]}" >/dev/null
    elif command -v dnf >/dev/null; then
      dnf install -y -q "${missing[@]}" >/dev/null
    else
      fail "缺少 ${missing[*]},请先装好"
    fi
  fi
  # 端口:已经由 Dokploy、Traefik 占着的(重复运行时)不算
  if ! docker_ready || ! docker ps -a --format '{{.Names}}' | grep -qx dokploy-traefik; then
    for port in "$TRAEFIK_HTTP_PORT" "$TRAEFIK_HTTPS_PORT"; do
      port_free "$port" || fail "端口 $port 已被占用,请先停掉占用它的程序"
    done
  fi
  if ! docker_ready || ! docker service inspect dokploy >/dev/null 2>&1; then
    port_free 3000 || fail "端口 3000 已被占用,请先停掉占用它的程序"
  fi
}

docker_ready() { command -v docker >/dev/null && docker info >/dev/null 2>&1; }
port_free() { ! (ss -ltnH "( sport = :$1 )" 2>/dev/null | grep -q .); }

install_docker() {
  step "安装 Docker"
  if docker_ready; then
    echo "已安装 $(docker version --format '{{.Server.Version}}'),跳过"
    return
  fi
  # Docker 官方的安装脚本(和 Dokploy 官方安装脚本的做法一样)
  curl -fsSL https://get.docker.com | sh
  systemctl enable --now docker
  docker_ready || fail "Docker 装好了但没有运行:systemctl status docker"
}

check_compose() {
  # 系统软件源装的 Docker(如 docker.io)常常没有 compose 插件:提前发现,别等到最后启动 Ferry 才报错
  docker compose version >/dev/null 2>&1 ||
    fail "缺少 docker compose 插件:Debian/Ubuntu 运行 apt-get install docker-compose-plugin,其他系统见 Docker 官方文档"
}

build_local_image() {
  local tag="$1"
  local ctx="$2"
  local version="" commit=""
  if command -v git >/dev/null 2>&1 && git -c safe.directory="$ctx" -C "$ctx" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    version="$(git -c safe.directory="$ctx" -C "$ctx" describe --tags --exact-match --match 'v*' 2>/dev/null || true)"
    commit="$(git -c safe.directory="$ctx" -C "$ctx" rev-parse --short=12 HEAD 2>/dev/null || true)"
  fi
  if [ -z "$version" ]; then
    version="${tag##*:}"
    [ -n "$version" ] || version="local"
  fi
  docker build --build-arg "FERRY_VERSION=$version" --build-arg "FERRY_COMMIT=$commit" -t "$tag" "$ctx"
}

# 准备 Ferry 镜像:默认先查本地再拉取;拉取失败且开启 FERRY_FALLBACK_BUILD=1 时回退为本地 docker build;
# 设置 FERRY_BUILD_LOCAL=1 时跳过拉取直接本地构建。在 write_env 之前执行,确保写入 .env 的是最终可用镜像。
prepare_ferry_image() {
  step "准备 Ferry 镜像"
  local target_image local_tag
  local_tag="${FERRY_LOCAL_IMAGE:-ferry:local}"

  if [ "${FERRY_BUILD_LOCAL:-0}" = 1 ]; then
    [ -n "${FERRY_BUILD_CONTEXT:-}" ] && [ -f "$FERRY_BUILD_CONTEXT/Dockerfile" ] ||
      fail "FERRY_BUILD_LOCAL=1 需要设置包含 Dockerfile 的 FERRY_BUILD_CONTEXT"
    local_tag="${FERRY_IMAGE:-$local_tag}"
    echo "本地构建镜像 ${local_tag}……"
    build_local_image "$local_tag" "$FERRY_BUILD_CONTEXT" || fail "本地构建镜像 $local_tag 失败"
    FERRY_IMAGE="$local_tag"
    return
  fi

  target_image="${FERRY_IMAGE:-}"
  if [ -z "$target_image" ] && [ -f "$ENV_FILE" ]; then
    target_image="$(env_value FERRY_IMAGE)"
  fi
  [ -n "$target_image" ] || fail "请设置 FERRY_IMAGE"

  if docker image inspect "$target_image" >/dev/null 2>&1; then
    echo "本地已有镜像 ${target_image},跳过拉取"
    return
  fi

  # 不含仓库前缀的纯本地标签(如 ferry:local)在允许回退时直接本地构建,避免无意义的 docker pull 报错
  if [[ "$target_image" != */* ]] && [ "${FERRY_FALLBACK_BUILD:-0}" = 1 ] && [ -n "${FERRY_BUILD_CONTEXT:-}" ] && [ -f "$FERRY_BUILD_CONTEXT/Dockerfile" ]; then
    echo "本地缺少镜像 ${target_image},使用当前源码重新构建 ${local_tag}……"
    build_local_image "$local_tag" "$FERRY_BUILD_CONTEXT" || fail "本地构建镜像 $local_tag 失败"
    FERRY_IMAGE="$local_tag"
    return
  fi

  echo "尝试拉取预构建镜像 ${target_image}……"
  if docker pull "$target_image"; then
    return
  fi

  if [ "${FERRY_FALLBACK_BUILD:-0}" = 1 ] && [ -n "${FERRY_BUILD_CONTEXT:-}" ] && [ -f "$FERRY_BUILD_CONTEXT/Dockerfile" ]; then
    echo "拉取 ${target_image} 失败,自动回退为本地构建 ${local_tag}……"
    build_local_image "$local_tag" "$FERRY_BUILD_CONTEXT" || fail "本地构建镜像 $local_tag 失败"
    FERRY_IMAGE="$local_tag"
    return
  fi

  fail "没有镜像 $target_image:先 docker load,或者确认能从镜像仓库拉到"
}

setup_swarm() {
  step "开启 Docker Swarm"
  if [ "$(docker info --format '{{.Swarm.LocalNodeState}}')" = active ]; then
    echo "已开启,跳过"
  else
    local addr="${ADVERTISE_ADDR:-$(ip route get 1.1.1.1 2>/dev/null | awk '{for (i = 1; i < NF; i++) if ($i == "src") print $(i + 1)}')}"
    [ -n "$addr" ] || fail "找不到本机地址,请设置 ADVERTISE_ADDR"
    docker swarm init --advertise-addr "$addr" >/dev/null
  fi
  docker network inspect dokploy-network >/dev/null 2>&1 ||
    docker network create --driver overlay --attachable dokploy-network >/dev/null
}

# 和 Dokploy 官方安装脚本一样的服务,只是固定了版本(官方脚本装最新版)
install_dokploy() {
  step "安装 Dokploy $DOKPLOY_VERSION"
  mkdir -p /etc/dokploy && chmod 755 /etc/dokploy
  docker secret inspect dokploy_postgres_password >/dev/null 2>&1 ||
    openssl rand -base64 32 | tr -d "=+/" | cut -c1-32 | docker secret create dokploy_postgres_password - >/dev/null
  docker secret inspect dokploy_auth_secret >/dev/null 2>&1 ||
    openssl rand -hex 32 | docker secret create dokploy_auth_secret - >/dev/null

  docker service inspect dokploy-postgres >/dev/null 2>&1 || docker service create \
    --name dokploy-postgres \
    --constraint 'node.role==manager' \
    --network dokploy-network \
    --env POSTGRES_USER=dokploy \
    --env POSTGRES_DB=dokploy \
    --secret source=dokploy_postgres_password,target=/run/secrets/postgres_password \
    --env POSTGRES_PASSWORD_FILE=/run/secrets/postgres_password \
    --mount type=volume,source=dokploy-postgres,target=/var/lib/postgresql/data \
    --detach \
    "$POSTGRES_IMAGE" >/dev/null

  docker service inspect dokploy >/dev/null 2>&1 || docker service create \
    --name dokploy \
    --replicas 1 \
    --network dokploy-network \
    --mount type=bind,source=/var/run/docker.sock,target=/var/run/docker.sock \
    --mount type=bind,source=/etc/dokploy,target=/etc/dokploy \
    --mount type=volume,source=dokploy,target=/root/.docker \
    --secret source=dokploy_postgres_password,target=/run/secrets/postgres_password \
    --secret source=dokploy_auth_secret,target=/run/secrets/dokploy_auth_secret \
    --publish published=3000,target=3000,mode=host \
    --update-parallelism 1 \
    --update-order stop-first \
    --constraint 'node.role == manager' \
    -e RELEASE_TAG=latest \
    -e POSTGRES_PASSWORD_FILE=/run/secrets/postgres_password \
    -e BETTER_AUTH_SECRET_FILE=/run/secrets/dokploy_auth_secret \
    --detach \
    "dokploy/dokploy:$DOKPLOY_VERSION" >/dev/null

  echo "等 Dokploy 启动(最多 5 分钟)……"
  for _ in $(seq 1 100); do
    [ -f "$TRAEFIK_YML" ] && curl -fsS -o /dev/null "$DOKPLOY_URL" 2>/dev/null && return
    sleep 3
  done
  fail "Dokploy 没有起来:docker service logs dokploy"
}

# 建 Dokploy 的管理员、生成给 Ferry 用的 API key(docs/dokploy-findings.md“无人值守安装”)。
# 装好到注册之间,谁先打开 3000 端口谁就能注册成 owner,所以 Dokploy 一起来就注册。
# 已经有 .env 和 API key 时(重复运行)跳过
dokploy_api_key() {
  step "建 Dokploy 管理员和 API key"
  if [ -f "$ENV_FILE" ] && [ -n "$(env_value DOKPLOY_API_KEY)" ]; then
    echo ".env 里已有 DOKPLOY_API_KEY,跳过"
    return
  fi
  local jar email password status org key
  jar="$(mktemp)"
  email="${DOKPLOY_ADMIN_EMAIL:-admin@ferry.local}"
  password="$(openssl rand -base64 24 | tr -d '=+/')"
  status="$(curl -sS -o /dev/null -w '%{http_code}' -c "$jar" -H "origin: $DOKPLOY_URL" -H 'content-type: application/json' \
    -d "$(jq -n --arg e "$email" --arg p "$password" '{email: $e, password: $p, name: "Ferry", lastName: "Admin"}')" \
    "$DOKPLOY_URL/api/auth/sign-up/email")"
  if [ "$status" != 200 ]; then
    fail "Dokploy 管理员注册失败(HTTP $status)。如果之前已经在网页上注册过:在 Dokploy 个人设置里生成 API key,写进 $ENV_FILE 的 DOKPLOY_API_KEY 后重新运行"
  fi
  # 登录信息只写进文件,不打印
  (umask 077 && printf 'Dokploy 管理页面:http://服务器IP:3000\n邮箱:%s\n密码:%s\n' "$email" "$password" >"$DOKPLOY_LOGIN_FILE")

  org="$(curl -fsS -b "$jar" "$DOKPLOY_URL/api/trpc/organization.all" | jq -r '.result.data.json[0].id // empty')"
  [ -n "$org" ] || fail "读不到 Dokploy 的组织"
  # 一定要关掉限流:不关时每天只能调 10 次,Ferry 很快就用不了
  key="$(curl -fsS -b "$jar" -H "origin: $DOKPLOY_URL" -H 'content-type: application/json' \
    -d "$(jq -n --arg o "$org" '{json: {name: "ferry", rateLimitEnabled: false, metadata: {organizationId: $o}}}')" \
    "$DOKPLOY_URL/api/trpc/user.createApiKey" | jq -r '.result.data.json.key // empty')"
  rm -f "$jar"
  [ -n "$key" ] || fail "生成 Dokploy API key 失败"
  DOKPLOY_API_KEY_NEW="$key"
}

# 改 traefik.yml:关掉管理接口;去掉 Let's Encrypt(内网申请不到,只会反复重试、刷日志),
# 但 websecure 入口要保留 tls: {},不然应用的 https 路由不接 TLS 连接(docs/dokploy-findings.md)
patch_traefik_yml() {
  local file="$1"
  sed -i 's/^\([[:space:]]*\)insecure: true/\1insecure: false/' "$file"
  # 入口上的 tls 只有 certResolver 一项时,换成 tls: {}
  awk '
    /^[[:space:]]*tls:[[:space:]]*$/ { pending = $0; next }
    pending != "" {
      if ($0 ~ /^[[:space:]]*certResolver:[[:space:]]*letsencrypt[[:space:]]*$/) { sub(/tls:[[:space:]]*$/, "tls: {}", pending); print pending; pending = ""; next }
      print pending; pending = ""
    }
    { print }
    END { if (pending != "") print pending }
  ' "$file" >"$file.tmp" && mv "$file.tmp" "$file"
  # Traefik 默认 60 秒内没收完请求就断开,网速慢的人传大文件传不完(应用单个文件最大 100 MB)
  if ! grep -q respondingTimeouts "$file"; then
    awk '
      { print }
      /^[[:space:]]+address:[[:space:]]*["'"'"']?:(80|443)["'"'"']?[[:space:]]*$/ {
        indent = $0; sub(/address:.*/, "", indent)
        print indent "transport:"
        print indent "  respondingTimeouts:"
        print indent "    readTimeout: 20m"
      }
    ' "$file" >"$file.tmp" && mv "$file.tmp" "$file"
  fi
  # 去掉整个 certificatesResolvers 段(到下一个顶层键为止)
  awk '
    /^certificatesResolvers:/ { skip = 1; next }
    skip && /^[^[:space:]]/ { skip = 0 }
    !skip { print }
  ' "$file" >"$file.tmp" && mv "$file.tmp" "$file"
}

start_traefik() {
  step "配置并启动 Traefik"
  local before
  before="$(cksum <"$TRAEFIK_YML")"
  patch_traefik_yml "$TRAEFIK_YML"
  if docker ps -a --format '{{.Names}}' | grep -qx dokploy-traefik; then
    # 重复运行时配置没变就不重启:重启期间所有应用都打不开
    if [ "$before" != "$(cksum <"$TRAEFIK_YML")" ]; then
      docker restart dokploy-traefik >/dev/null
    else
      docker start dokploy-traefik >/dev/null
      echo "配置没变,不重启"
    fi
  else
    local bind_prefix
    bind_prefix="$(traefik_bind_prefix)"
    docker run -d \
      --name dokploy-traefik \
      --restart always \
      --network dokploy-network \
      -v "$TRAEFIK_YML":/etc/traefik/traefik.yml \
      -v /etc/dokploy/traefik/dynamic:/etc/dokploy/traefik/dynamic \
      -v /var/run/docker.sock:/var/run/docker.sock:ro \
      -p "${bind_prefix}${TRAEFIK_HTTP_PORT}:80/tcp" \
      -p "${bind_prefix}${TRAEFIK_HTTPS_PORT}:443/tcp" \
      -p "${bind_prefix}${TRAEFIK_HTTPS_PORT}:443/udp" \
      "$TRAEFIK_IMAGE" >/dev/null
  fi
}

env_value() { sed -n "s/^$1=//p" "$ENV_FILE" | tail -1; }

# 写 .env:只在没有时新建。地址(PUBLIC_URL、APPS_DOMAIN、APPS_URL_SCHEME)不写,由设置向导设置
write_env() {
  step "生成 Ferry 的配置 $ENV_FILE"
  if [ -f "$ENV_FILE" ]; then
    echo "已存在,不覆盖"
    if [ -n "${FERRY_IMAGE:-}" ] && [ "$FERRY_IMAGE" != "$(env_value FERRY_IMAGE)" ]; then
      (
        umask 077
        awk -v val="$FERRY_IMAGE" '
          BEGIN { replaced = 0 }
          /^FERRY_IMAGE=/ { print "FERRY_IMAGE=" val; replaced = 1; next }
          { print }
          END { if (!replaced) print "FERRY_IMAGE=" val }
        ' "$ENV_FILE" >"$ENV_FILE.tmp" && mv "$ENV_FILE.tmp" "$ENV_FILE"
      )
      echo "镜像换成 $FERRY_IMAGE"
    fi
    if [ -n "${DOKPLOY_API_KEY_NEW:-}" ] && [ -z "$(env_value DOKPLOY_API_KEY)" ]; then
      sed -i "s/^DOKPLOY_API_KEY=.*/DOKPLOY_API_KEY=$DOKPLOY_API_KEY_NEW/" "$ENV_FILE"
      grep -q '^DOKPLOY_API_KEY=' "$ENV_FILE" || echo "DOKPLOY_API_KEY=$DOKPLOY_API_KEY_NEW" >>"$ENV_FILE"
    fi
    return
  fi
  (
    umask 077
    cat >"$ENV_FILE" <<EOF
# 由 install.sh 生成。地址、证书、管理员在设置向导里设置,不写在这里(写了的话向导和证书页就改不了)。
# GATEWAY_SECRET、SECRETS_KEY 不能改:改了所有人要重新登录、保存过的应用密钥再也解不开。把这个文件另外备份到安全的地方
FERRY_IMAGE=$FERRY_IMAGE
DOKPLOY_API_KEY=${DOKPLOY_API_KEY_NEW:-}
POSTGRES_PASSWORD=$(openssl rand -hex 32)
GATEWAY_SECRET=$(openssl rand -hex 32)
SECRETS_KEY=$(openssl rand -hex 32)
ADMIN_USERS=
EOF
  )
}

start_ferry() {
  step "启动 Ferry"
  docker image inspect "$(env_value FERRY_IMAGE)" >/dev/null 2>&1 || docker pull "$(env_value FERRY_IMAGE)" ||
    fail "没有镜像 $(env_value FERRY_IMAGE):先 docker load,或者确认能从镜像仓库拉到"
  (cd "$DEPLOY_DIR" && docker compose up -d)
  echo "等 Ferry 启动(最多 2 分钟)……"
  for _ in $(seq 1 40); do
    [ "$(docker inspect -f '{{.State.Health.Status}}' "$(cd "$DEPLOY_DIR" && docker compose ps -q ferry)" 2>/dev/null)" = healthy ] && return
    sleep 3
  done
  fail "Ferry 没有起来:cd $DEPLOY_DIR && docker compose logs ferry"
}

# 拦住容器绕过宿主机访问 Dokploy 3000 端口、云元数据地址及企业私网横向探测(IPv4 + IPv6),规则见 firewall.example.sh。
# 管理员从外面访问不受影响;有内网镜像/npm 代理时设 ALLOW_EGRESS_V4_CIDRS。重启后不保留:长期生效用 iptables-persistent 保存
configure_firewall() {
  step "防火墙:容器管理面隔离与内网出站防护"
  if [ "${SKIP_FIREWALL:-}" = 1 ]; then
    echo "SKIP_FIREWALL=1,跳过"
    return
  fi
  # 加不上只提醒并打印真实原因,不中止:Ferry 已经起来了,后面还要打印设置码
  local fw_err
  if fw_err=$("$DEPLOY_DIR/firewall.example.sh" 2>&1 >/dev/null); then
    echo "已添加(重启后不保留,长期生效要用 iptables-persistent 保存)"
  else
    echo "没加上:${fw_err:-未知错误}。安装照常完成;请按 firewall.example.sh 里的说明排查后手动执行" >&2
  fi
}

finish() {
  local ip code
  ip="${ADVERTISE_ADDR:-$(ip route get 1.1.1.1 2>/dev/null | awk '{for (i = 1; i < NF; i++) if ($i == "src") print $(i + 1)}')}"
  code="$(cd "$DEPLOY_DIR" && docker compose exec -T ferry cat /data/state/setup-code 2>/dev/null || true)"
  echo
  if [ -z "$code" ]; then
    echo "Ferry 已经启动,并且已经完成过初始化(.env 里写了地址,或者向导已经做完),不需要设置向导。"
    return
  fi
  if [ "$TRAEFIK_HTTPS_PORT" != 443 ] || [ "$TRAEFIK_BIND_ADDR" = "127.0.0.1" ] || [ "$TRAEFIK_BIND_ADDR" = "::1" ]; then
    local upstream_host="${TRAEFIK_BIND_ADDR:-127.0.0.1}"
    cat <<EOF
装好了(Traefik 监听在 ${upstream_host}:${TRAEFIK_HTTP_PORT}/${TRAEFIK_HTTPS_PORT})。接下来完成前置反代和初始化:

  1. 在宿主机前置 Nginx 中将 ferry.<域名> 和 *.apps.<域名> 反代到 https://${upstream_host}:${TRAEFIK_HTTPS_PORT}(示例见 deploy/README.md)
  2. 打开 https://<你的Ferry域名>/setup
  3. 输入设置码:$code

忘了设置码时:cd $DEPLOY_DIR && docker compose exec ferry cat /data/state/setup-code
Dokploy 管理页面的登录信息在 $DOKPLOY_LOGIN_FILE(只有 root 能读)。
请把 $ENV_FILE 另外备份到安全的地方:里面的 SECRETS_KEY 丢了,所有应用的密钥都无法解密。
EOF
    return
  fi
  cat <<EOF
装好了。接下来在浏览器里完成设置:

  1. 打开 https://$ip/setup(浏览器会提示一次证书警告,继续访问即可)
  2. 输入设置码:$code

忘了设置码时:cd $DEPLOY_DIR && docker compose exec ferry cat /data/state/setup-code
Dokploy 管理页面的登录信息在 $DOKPLOY_LOGIN_FILE(只有 root 能读)。
请把 $ENV_FILE 另外备份到安全的地方:里面的 SECRETS_KEY 丢了,所有应用的密钥都无法解密。
EOF
}

main() {
  check_system
  install_docker
  check_compose
  prepare_ferry_image
  setup_swarm
  install_dokploy
  dokploy_api_key
  # 拿到 API key 马上写进 .env:后面哪一步失败了,重新运行时 key 还在(Dokploy 管理员只能注册一次)
  write_env
  start_traefik
  start_ferry
  configure_firewall
  finish
}

# 测试时 source 这个文件只取函数,不执行
if [ "${BASH_SOURCE[0]}" = "$0" ]; then main "$@"; fi
