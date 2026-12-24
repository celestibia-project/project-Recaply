FROM node:22-alpine

RUN apk add --no-cache ffmpeg wget

WORKDIR /app

COPY backend/package.json backend/package-lock.json ./backend/
RUN cd backend && npm ci --omit=dev

COPY backend/src ./backend/src
COPY backend/public ./backend/public
COPY extension ./extension
RUN rm -rf ./extension/test && mkdir -p /data && chown -R node:node /app /data

ENV NODE_ENV=production \
    PORT=8787 \
    DATA_DIR=/data \
    LOCAL_STORAGE_DIR=/data/local-s3 \
    EXTENSION_DIR=/app/extension

VOLUME ["/data"]
EXPOSE 8787

USER node

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8787/health || exit 1

WORKDIR /app/backend
CMD ["node", "src/server.js"]
