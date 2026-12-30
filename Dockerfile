# booking-consult —— 零依赖 Node 服务（node:http + node:sqlite）
# 镜像里只放运行所需文件；数据目录 /app/data 由 compose 挂载持久化。
FROM node:24-alpine

# 固定北京时间（服务端逻辑本身用 Intl 指定 Asia/Shanghai，这里同步容器时区方便排障）
RUN apk add --no-cache tzdata \
    && cp /usr/share/zoneinfo/Asia/Shanghai /etc/localtime \
    && echo "Asia/Shanghai" > /etc/timezone

WORKDIR /app
COPY package.json ./
COPY server.js db.js mailer.js index.html admin.html booking.html ui.js qr.png qr.svg favicon.svg favicon.ico favicon.png hancic-mark.svg hancic-mark-light.svg ./
RUN mkdir -p /app/data

ENV NODE_ENV=production \
    TZ=Asia/Shanghai \
    HOST=0.0.0.0 \
    PORT=8790 \
    DB_PATH=/app/data/booking.db

EXPOSE 8790
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8790/api/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
