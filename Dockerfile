FROM node:22-alpine

WORKDIR /app

COPY README.md ./README.md
COPY web ./web

RUN mkdir -p /data/chats /data/assets/images /data/assets/audio /imports

ENV HOST=0.0.0.0
ENV PORT=4312
ENV CHATS_DIR=/data/chats
ENV ASSETS_DIR=/data/assets
ENV IMPORT_ROOTS=/imports

VOLUME ["/data/chats", "/data/assets", "/imports"]

EXPOSE 4312

CMD ["node", "web/server.js"]
