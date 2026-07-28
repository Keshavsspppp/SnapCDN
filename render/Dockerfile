# Render runs one container per service, and a persistent disk can only attach
# to one service — so the two-container split used locally cannot work here.
# Nginx and the origin therefore share a single container, which is what lets
# edge purging and edge-hit log ingestion keep working.
#
# It also removes a wart: docker-compose has to pin the API to uid 101 so it can
# unlink cache files Nginx wrote. One container, one user, no such problem.
#
# Build context is the repo root:
#   docker build -f render/Dockerfile .
FROM node:24-bookworm-slim

# gettext-base supplies envsubst, used to inject Render's $PORT into the config.
RUN apt-get update \
  && apt-get install -y --no-install-recommends nginx gettext-base \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
ENV NODE_ENV=production

COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY server/src ./src
COPY render/nginx.conf.template /etc/nginx/nginx.conf.template
COPY render/start.sh /start.sh
RUN chmod +x /start.sh

# Both live on the container's own filesystem. Ephemeral by design: a cache is
# meant to be disposable, and losing it on redeploy only costs a cold rebuild.
RUN mkdir -p /var/cache/nginx/img /var/log/edge

ENV EDGE_CACHE_DIR=/var/cache/nginx/img \
    EDGE_ACCESS_LOG=/var/log/edge/access.log \
    # Render's proxy sits in front of Nginx, so the client IP is two hops away.
    # Get this wrong and every request shares one rate-limit bucket.
    TRUST_PROXY_HOPS=2

CMD ["/start.sh"]
