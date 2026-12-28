#!/usr/bin/env bash
# 用模板的 Dockerfile 实际构建几种代码包,检查依赖的安装方式(任务 5.2)。需要 Docker 和 Node.js,要能连 npm 源。
# 改了模板的 Dockerfile、依赖或基础镜像后运行;CI 也会跑。
#   bash scripts/check-template-builds.sh
# 需要给 docker build 加参数时(如 --network host)放在环境变量 DOCKER_BUILD_ARGS 里。
set -euo pipefail

TEMPLATES="$(cd "$(dirname "${BASH_SOURCE[0]}")/../packages/templates" && pwd)"
WORK="$(mktemp -d)"
IMAGE="ferry-template-check-$$"
trap 'rm -rf "$WORK"; docker image ls -q --filter "reference=$IMAGE" | sort -u | xargs -r docker image rm -f >/dev/null' EXIT

LOCKED="已按 package-lock.json 安装依赖"
NO_LOCK="代码包里没有 package-lock.json"
FALLBACK="package-lock.json 用不了"

# 从模板复制出一个代码包
new() { cp -R "$TEMPLATES/$2" "$WORK/$1"; }

# 在代码包目录里用 Node.js 改一个 JSON 文件,j 是文件内容
edit() { (cd "$WORK/$1" && node -e "const fs = require('fs'); const j = JSON.parse(fs.readFileSync('$2', 'utf8')); $3; fs.writeFileSync('$2', JSON.stringify(j, null, 2))"); }

# 构建,并检查日志里有预期的那句话
check() {
  local name="$1" expected="$2" log="$WORK/$1.log"
  # RUN 命令本身也会打印出来,只看命令的输出(开头是秒数)
  # shellcheck disable=SC2086
  if ! docker build --progress=plain ${DOCKER_BUILD_ARGS:-} -t "$IMAGE:$name" "$WORK/$name" >"$log" 2>&1; then
    tail -40 "$log"; echo "✗ $name:构建失败"; return 1
  fi
  if ! grep -qE "^#[0-9]+ [0-9.]+ $expected" "$log"; then
    tail -40 "$log"; echo "✗ $name:日志里没有“$expected”"; return 1
  fi
  echo "✓ $name:$expected"
}

new static static
new postgres node-postgres

new no-lock node-postgres
rm "$WORK/no-lock/package-lock.json"

# agent 在 package.json 里加了依赖,没有更新锁文件
new stale-lock node-postgres
edit stale-lock package.json 'j.dependencies.ms = "^2.1.3"'

new broken-lock node-postgres
echo '{' >"$WORK/broken-lock/package-lock.json"

# 带 vite 前端;linux-lock 的锁文件完整,mac-lock 去掉 Linux 用的可选依赖,和在 Mac 上受 npm/cli#4828 影响生成的一样
new linux-lock node-postgres
mkdir "$WORK/linux-lock/web"
echo '<!doctype html><title>t</title><script type="module">console.log(1)</script>' >"$WORK/linux-lock/web/index.html"
echo 'export default { root: "web", build: { outDir: "../dist/public", emptyOutDir: true } };' >"$WORK/linux-lock/vite.config.js"
edit linux-lock package.json 'j.scripts.build = "vite build && tsc"; j.devDependencies.vite = "^6.0.0"'
(cd "$WORK/linux-lock" && npm install --package-lock-only --silent)
cp -R "$WORK/linux-lock" "$WORK/mac-lock"
edit mac-lock package-lock.json 'for (const k in j.packages) if (k.includes("linux")) delete j.packages[k]'

pids=()
check static "$LOCKED" & pids+=($!)
check postgres "$LOCKED" & pids+=($!)
check no-lock "$NO_LOCK" & pids+=($!)
check stale-lock "$FALLBACK" & pids+=($!)
check broken-lock "$FALLBACK" & pids+=($!)
check linux-lock "$LOCKED" & pids+=($!)
check mac-lock "$FALLBACK" & pids+=($!)
failed=0
for pid in "${pids[@]}"; do wait "$pid" || failed=1; done
[ "$failed" = 0 ] || exit 1

# 运行镜像里装到的版本和锁文件一致
want="$(node -p "require('$TEMPLATES/node-postgres/package-lock.json').packages['node_modules/pg'].version")"
got="$(docker run --rm "$IMAGE:postgres" node -p "require('pg/package.json').version")"
[ "$got" = "$want" ] || { echo "✗ 运行镜像里的 pg 是 $got,锁文件里是 $want"; exit 1; }
echo "✓ 运行镜像里的 pg 和锁文件一致($got)"
