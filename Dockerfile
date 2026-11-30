# 从源码构建的镜像（会跑 Expo 导出 + tsc，首次约 5～15 分钟）
# 如果你的 NAS 只想跑 `docker compose up -d --build` 一条命令，用这个配合仓库根的
# docker-compose.yml 即可。想跳过 Expo/tsc、只在 NAS 装依赖，用 deploy/nas/ 里的发布包。

# 依赖源：默认国内镜像，避免 NAS 卡在 registry.npmjs.org
ARG NPM_REGISTRY=https://registry.npmmirror.com

# ---- Web 构建阶段：把 Expo web export 产物做进镜像，避免"只有 API 没有 UI" ----
FROM node:24-bookworm-slim AS web
ARG NPM_REGISTRY
ENV CI=1
WORKDIR /web
COPY app/package.json app/package-lock.json ./
# package-lock.json 里是 registry.npmjs.org 的绝对 URL，--registry 不会覆盖它，必须先替换
RUN if [ -n "$NPM_REGISTRY" ]; then \
      sed -i "s#https://registry.npmjs.org#${NPM_REGISTRY}#g" package-lock.json; \
    fi \
 && npm ci --registry="${NPM_REGISTRY}" \
 && npm cache clean --force
COPY app/ ./
RUN npx expo export --platform web --output-dir dist

# ---- 后端构建阶段 ----
FROM node:24-bookworm-slim AS build
ARG NPM_REGISTRY
ARG BUILD_SQLITE_FROM_SOURCE=
WORKDIR /build
# better-sqlite3 优先用预编译二进制；prebuild 不可用时回退到源码编译，因此需要工具链
# （仅存在于构建阶段，运行镜像不含）
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*
COPY server/package.json server/package-lock.json ./
RUN if [ -n "$NPM_REGISTRY" ]; then \
      sed -i "s#https://registry.npmjs.org#${NPM_REGISTRY}#g" package-lock.json; \
    fi \
 && if [ -n "$BUILD_SQLITE_FROM_SOURCE" ]; then export npm_config_build_from_source=1; fi \
 && npm ci --include=dev --registry="${NPM_REGISTRY}" \
 && npm cache clean --force
COPY server/tsconfig.json ./
COPY server/src ./src
RUN npm run build && npm prune --omit=dev

# ---- 运行阶段 ----
FROM node:24-bookworm-slim
ENV NODE_ENV=production \
    PORT=3000 \
    DATA_DIR=/app/data \
    WEB_DIR=/app/web
WORKDIR /app
COPY --from=build /build/node_modules ./node_modules
COPY --from=build /build/dist ./dist
COPY --from=build /build/package.json ./package.json
COPY --from=web /web/dist ./web
COPY server/scripts/smtp-diag.cjs ./scripts/smtp-diag.cjs
RUN mkdir -p /app/data
EXPOSE 3000
VOLUME ["/app/data"]
# 健康检查复用 API 自身，不需要额外安装 curl
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/index.js"]
