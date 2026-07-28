# Debian slim rather than Alpine: sharp ships prebuilt glibc binaries for
# linux-x64, so there is no native build step here. The musl prebuilds exist but
# are easier to get subtly wrong.
FROM node:24-bookworm-slim

WORKDIR /app
ENV NODE_ENV=production

# Copy manifests first so `npm ci` is cached until dependencies actually change.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY src ./src

# The base image ships an unprivileged `node` user; nothing here needs root.
USER node

EXPOSE 8787

# No curl or wget in slim, and none is needed — node can do the probe itself.
HEALTHCHECK --interval=10s --timeout=5s --start-period=30s --retries=6 \
  CMD node -e "fetch('http://127.0.0.1:8787/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/index.js"]
