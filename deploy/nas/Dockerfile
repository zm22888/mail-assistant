# 免编译镜像（NAS 用）
# 源码已在开发机编译完成（server/dist + server/web 已随包提供），
# 这里只安装生产依赖并启动，构建时间约 1–3 分钟，不跑 Expo、不跑 tsc。
FROM node:24-bookworm-slim

# 依赖源：默认走国内镜像。想用官方源就 --build-arg NPM_REGISTRY=https://registry.npmjs.org
ARG NPM_REGISTRY=https://registry.npmmirror.com
# better-sqlite3 的原生模块默认从 GitHub 下载预编译包；
# 若 NAS 访问 GitHub 失败，改成 --build-arg BUILD_SQLITE_FROM_SOURCE=1 现场编译（会慢几分钟）
ARG BUILD_SQLITE_FROM_SOURCE=

ENV NODE_ENV=production \
    PORT=3000 \
    DATA_DIR=/app/data \
    WEB_DIR=/app/web \
    TZ=Asia/Shanghai

WORKDIR /app

# python3/make/g++ 仅在"编译 better-sqlite3"时用得上，留着也无妨（约 60MB）
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ ca-certificates tzdata \
 && rm -rf /var/lib/apt/lists/*

COPY server/package.json server/package-lock.json ./

# package-lock.json 里的下载地址指向 registry.npmjs.org，先替换成实际使用的镜像，
# 否则 --registry 参数不会生效（npm 会照着 lock 里的绝对 URL 下载）
RUN set -eux; \
    if [ -n "$NPM_REGISTRY" ]; then \
      sed -i "s#https://registry.npmjs.org#${NPM_REGISTRY}#g" package-lock.json; \
    fi; \
    if [ -n "$BUILD_SQLITE_FROM_SOURCE" ]; then export npm_config_build_from_source=1; fi; \
    npm ci --omit=dev --registry="${NPM_REGISTRY}"; \
    npm cache clean --force

COPY server/dist ./dist
COPY server/web ./web
COPY server/scripts/smtp-diag.cjs ./scripts/smtp-diag.cjs

RUN mkdir -p /app/data
EXPOSE 3000
VOLUME ["/app/data"]

# 健康检查复用 API 自身，不额外安装 curl
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/index.js"]
