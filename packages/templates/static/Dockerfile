# 第一步:装全部依赖。有 package-lock.json 时按它装(npm ci),同一份代码每次构建装到的版本一样。
# 锁文件用不了时去掉它、按 package.json 重新装,不让原来能构建的应用构建不了:
# - 和 package.json 对不上,npm ci 会报错;
# - 在 Mac、Windows 上生成的锁文件可能缺 Linux 用的可选依赖(如 vite 用到的 rollup),npm ci 不报错,要先检查
FROM node:22.24.0-alpine3.25 AS deps
WORKDIR /app
COPY package.json package-lock.json* ./
RUN if [ ! -f package-lock.json ]; then \
      echo "代码包里没有 package-lock.json,按 package.json 里的版本范围安装依赖"; npm install; \
    elif node -e 'const p = JSON.parse(require("fs").readFileSync("package-lock.json", "utf8")).packages ?? {}; const paths = Object.keys(p); const missing = Object.values(p).flatMap((x) => Object.keys(x.optionalDependencies ?? {})).filter((n) => n.includes("linux") && n.includes(process.arch) && !paths.some((k) => k.endsWith("node_modules/" + n))); if (missing.length) { console.log("package-lock.json 缺少 Linux 用的依赖:" + missing.join("、")); process.exit(1); }' && npm ci; then \
      echo "已按 package-lock.json 安装依赖"; \
    else \
      echo "package-lock.json 用不了(原因见上面),这次构建不用它,按 package.json 里的版本范围重新安装。要修好它:在应用目录里删掉 node_modules 和 package-lock.json,运行 npm install,把新的 package-lock.json 一起打包"; \
      rm -rf node_modules package-lock.json; npm install; \
    fi

# 第二步:做类型检查并编译服务端代码
FROM deps AS build
COPY . .
RUN npx tsc

# 第三步:只带编译结果和页面文件(这个模板运行时没有依赖)
FROM node:22.24.0-alpine3.25
WORKDIR /app
COPY package.json ./
COPY --from=build /app/dist ./dist
COPY public ./public
# Ferry 每晚清理镜像时留下带这个标记的(各版本的镜像留着回滚用)
LABEL ferry.app=1
USER node
CMD ["node", "dist/server.js"]
