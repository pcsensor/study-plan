# BSP 九周冲刺计划 · 生产镜像（零第三方依赖，仅需官方 Node 运行时）
FROM node:22-alpine

ENV NODE_ENV=production
WORKDIR /app

COPY --chown=node:node package.json server.js bsp-linux-plan.html ./
COPY --chown=node:node public ./public
COPY --chown=node:node scripts ./scripts

# 进度数据目录（compose 中挂载命名卷到 /data）
RUN mkdir -p /data && chown node:node /data
USER node

ENV HOST=0.0.0.0 \
    PORT=3000 \
    DATA_DIR=/data

EXPOSE 3000
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
