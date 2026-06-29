FROM node:22-slim
ENV DEBIAN_FRONTEND=noninteractive

RUN sed -i 's/Components: main/Components: main non-free non-free-firmware/' /etc/apt/sources.list.d/debian.sources && \
    apt-get update && \
    apt-get install -y --no-install-recommends \
    ffmpeg \
    curl \
    ca-certificates \
    openssl \
    python3 \
    intel-media-va-driver-non-free \
    vainfo \
    && curl -fsSL -o /usr/local/bin/yt-dlp https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp \
    && chmod +x /usr/local/bin/yt-dlp \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN NODE_OPTIONS=--dns-result-order=ipv4first \
    npm ci --omit=dev --fetch-timeout=120000 --fetch-retries=2

COPY server.js ./
COPY lib/ ./lib/
COPY routes/ ./routes/
COPY remote-upscaler/ ./remote-upscaler/
COPY extension/ ./extension/

ENV PORT=3000
ENV VIDEO_DIR=/data/videos
ENV DATA_DIR=/data/appdata

ENV HTTPS_PORT=443

VOLUME /data/videos
VOLUME /data/appdata

EXPOSE 3000
EXPOSE 443

CMD ["node", "server.js"]
