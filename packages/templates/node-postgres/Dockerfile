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

# 第二步:按 package.json 的 build 脚本构建(模板里是 tsc:类型检查并编译)。
# 类型错误会让构建失败,错误信息里有文件名和行号。带前端时 build 脚本先打包前端再编译服务端,
# 前端产物和服务端代码都放在 dist/ 里。没有 build 脚本的老应用照旧只跑 tsc
FROM deps AS build
COPY . .
RUN if [ "$(npm pkg get scripts.build)" = "{}" ]; then npx tsc; else npm run build; fi \
 && if [ ! -f dist/server.js ]; then echo "构建完成但没有生成 dist/server.js:package.json 的 build 脚本要用 tsc 把 src/server.ts 编译到 dist/(模板里是 \"build\": \"tsc\",带前端时是 \"vite build && tsc\")"; exit 1; fi

# 第三步:只带运行需要的东西。锁文件用第一步实际用的那份,运行时和构建时的依赖版本一致
FROM node:22.24.0-alpine3.25
WORKDIR /app
COPY --from=deps /app/package.json /app/package-lock.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
COPY migrations ./migrations
# Ferry 每晚清理镜像时留下带这个标记的(各版本的镜像留着回滚用)
LABEL ferry.app=1
USER node
CMD ["node", "dist/server.js"]
