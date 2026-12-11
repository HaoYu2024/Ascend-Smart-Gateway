# 昇腾智能网关 V0.1 — 单镜像（零依赖，仅需 Node.js 24 内置能力）
FROM node:24-alpine

LABEL org.opencontainers.image.title="Ascend Smart Gateway" \
      org.opencontainers.image.description="轻量级 AI 推理算力经营与调度网关 V0.1（算力可见）" \
      org.opencontainers.image.version="0.1.0"

WORKDIR /app

# 运行时不安装任何 npm 依赖：SQLite、HTTP、fetch 均为 Node.js 内置能力，
# 便于在无法访问公网 registry 的昇腾局点离线交付。
COPY package.json ./
COPY src ./src
COPY config ./config
COPY scripts ./scripts
COPY docs ./docs
COPY README.md ./
COPY .env.example ./

RUN mkdir -p /app/data && chown -R node:node /app
USER node

ENV NODE_ENV=production \
    SMART_GATE_PORT=8080 \
    SMART_GATE_PROFILE=local \
    SMART_GATE_LOG_FORMAT=json

EXPOSE 8080
VOLUME ["/app/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8080/healthz || exit 1

CMD ["sh", "-c", "exec node src/main.mjs --profile ${SMART_GATE_PROFILE}"]
