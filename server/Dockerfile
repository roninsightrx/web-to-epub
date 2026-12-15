# Build context: repository root (needs ../extension for the shared extraction/EPUB code).
FROM node:22-slim

# Fonts for the generated cover image (rendered from SVG by sharp/librsvg).
RUN apt-get update \
 && apt-get install -y --no-install-recommends fonts-dejavu-core fontconfig \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app/server
COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY extension/extract.js extension/build.js /app/extension/
COPY extension/lib/Readability.js /app/extension/lib/
COPY server/server.js server/extract-worker.js ./

# MALLOC_ARENA_MAX keeps glibc from holding on to memory freed by sharp/libvips.
ENV NODE_ENV=production PORT=8080 MALLOC_ARENA_MAX=2
EXPOSE 8080
USER node
# Keep the heap modest so the smallest (512 MB) instance is enough.
CMD ["node", "--max-old-space-size=256", "server.js"]
