FROM node:20-bookworm-slim

# Dependencias del sistema: curl (descarga CDN), python3 (yt-dlp fallback)
RUN apt-get update && apt-get install -y \
    curl \
    python3 \
    python-is-python3 \
    && apt-get clean && rm -rf /var/lib/apt/lists/*

# yt-dlp standalone (no requiere Python, funciona en x86_64)
RUN curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux \
    -o /usr/local/bin/yt-dlp && chmod a+rx /usr/local/bin/yt-dlp

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

# Crear carpetas persistentes (sobreescritas por volumes en docker-compose)
RUN mkdir -p public auth_info

COPY src/ ./src/

EXPOSE 3000
CMD ["node", "src/bot.js"]
