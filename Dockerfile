FROM node:24-bookworm-slim
RUN apt-get update -qq && apt-get install -y --no-install-recommends calibre fonts-noto-cjk && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY --chown=node:node src ./src
COPY --chown=node:node public ./public
RUN mkdir /data && chown node:node /data
USER node
ENV DATA_DIR=/data PORT=8787
EXPOSE 8787
CMD ["node", "src/server.mjs"]
