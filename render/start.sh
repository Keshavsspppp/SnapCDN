#!/bin/sh
set -e

# Render injects $PORT and expects the service to listen on it. Nginx takes that
# port; the origin moves to a private one behind it. Without this swap both
# processes would try to bind the same port and the container would crash-loop.
export NGINX_PORT="${PORT:-10000}"
export PORT=8787

# Only NGINX_PORT is substituted — every other $var in the template is Nginx's
# own ($remote_addr, $upstream_cache_status, …) and must survive untouched.
envsubst '${NGINX_PORT}' < /etc/nginx/nginx.conf.template > /etc/nginx/nginx.conf
nginx -t

echo "starting nginx on :${NGINX_PORT}, origin on :${PORT}"
nginx

# The origin runs in the foreground as PID 1, so if it dies the container dies
# and Render restarts it. A backgrounded origin would leave Nginx serving 502s
# from a container that still looked healthy.
exec node src/index.js
