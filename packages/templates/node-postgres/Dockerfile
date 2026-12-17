# 第一步:装全部依赖,按 package.json 的 build 脚本构建(模板里是 tsc:类型检查并编译)。
# 类型错误会让构建失败,错误信息里有文件名和行号。带前端时 build 脚本先打包前端再编译服务端,
# 前端产物和服务端代码都放在 dist/ 里。没有 build 脚本的老应用照旧只跑 tsc
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json ./
RUN npm install
COPY . .
RUN if [ "$(npm pkg get scripts.build)" = "{}" ]; then npx tsc; else npm run build; fi

# 第二步:只带运行需要的东西
FROM node:22-alpine
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY --from=build /app/dist ./dist
COPY migrations ./migrations
USER node
CMD ["node", "dist/server.js"]
