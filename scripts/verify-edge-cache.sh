#!/usr/bin/env bash
#
# Proves the edge cache is doing its job.
#
#   ./scripts/verify-edge-cache.sh -f photo.jpg     # upload, then test
#   ./scripts/verify-edge-cache.sh <assetId>        # test an existing asset
#
# Reads three signals per request:
#   X-Edge-Cache  MISS on the first request, HIT afterwards (Nginx)
#   X-Cache       the origin's variant cache (Stage 2), replayed from the
#                 cached response on an edge HIT
#   the edge access log, where upstream=- means Express was never contacted
#
set -euo pipefail

EDGE="${EDGE:-http://localhost:8090}"

# Only the -f upload path needs this; the image requests below are public.
# Get one from the browser console while signed in:
#   await window.Clerk.session.getToken()
CLERK_TOKEN="${CLERK_TOKEN:-}"

usage() { sed -n '3,10p' "$0" | sed 's/^# \{0,1\}//'; exit 1; }

ASSET_ID=""
UPLOAD_FILE=""
while [ $# -gt 0 ]; do
  case "$1" in
    -f|--file) UPLOAD_FILE="${2:-}"; shift 2 ;;
    -h|--help) usage ;;
    *) ASSET_ID="$1"; shift ;;
  esac
done

command -v curl >/dev/null || { echo "curl is required" >&2; exit 1; }

if [ -n "$UPLOAD_FILE" ]; then
  [ -f "$UPLOAD_FILE" ] || { echo "No such file: $UPLOAD_FILE" >&2; exit 1; }
  echo "==> Uploading $UPLOAD_FILE through the edge"
  response=$(curl -sS -X POST "$EDGE/api/assets" \
    -H "Authorization: Bearer $CLERK_TOKEN" -F "file=@$UPLOAD_FILE")
  ASSET_ID=$(printf '%s' "$response" | sed -n 's/.*"assetId":"\([^"]*\)".*/\1/p')
  if [ -z "$ASSET_ID" ]; then
    case "$response" in
      *unauthenticated*)
        echo "Upload rejected: uploads need a Clerk session token." >&2
        echo "  Sign in at http://localhost:5173, then in the browser console:" >&2
        echo "    await window.Clerk.session.getToken()" >&2
        echo "  and re-run with:  CLERK_TOKEN=<token> bash $0 -f $UPLOAD_FILE" >&2
        ;;
      *) echo "Upload failed: $response" >&2 ;;
    esac
    exit 1
  fi
  echo "    assetId=$ASSET_ID"
  echo
fi

[ -n "$ASSET_ID" ] || usage

# A random width guarantees a cold cache key on both layers, so the first
# request is a genuine MISS even on a re-run.
WIDTH=$(( (RANDOM % 900) + 200 ))
URL="$EDGE/img/$ASSET_ID?w=$WIDTH&format=webp&q=80"

echo "==> $URL"
echo

probe() {
  local label="$1"
  # -o /dev/null discards the image; -D - keeps the headers.
  local headers
  headers=$(curl -sS -o /dev/null -D - "$URL")
  local status edge origin etag
  status=$(printf '%s' "$headers" | awk 'NR==1{print $2}')
  edge=$(printf '%s'  "$headers" | awk 'BEGIN{IGNORECASE=1}/^x-edge-cache:/{print $2}' | tr -d '\r')
  origin=$(printf '%s' "$headers" | awk 'BEGIN{IGNORECASE=1}/^x-cache:/{print $2}' | tr -d '\r')
  etag=$(printf '%s'  "$headers" | awk 'BEGIN{IGNORECASE=1}/^etag:/{print $2}' | tr -d '\r')
  printf '%-10s status=%s  X-Edge-Cache=%-6s X-Cache=%-6s ETag=%s\n' \
    "$label" "$status" "${edge:--}" "${origin:--}" "${etag:--}"
}

probe "request 1"
probe "request 2"
probe "request 3"

echo
HEADERS=$(curl -sS -o /dev/null -D - "$URL")
STATUS=$(printf '%s' "$HEADERS" | awk 'NR==1{print $2}')
if [ "$STATUS" = "200" ]; then
  echo "==> Conditional request with the stored ETag (expect 304)"
  ETAG=$(printf '%s' "$HEADERS" | awk 'BEGIN{IGNORECASE=1}/^etag:/{print $2}' | tr -d '\r')
  curl -sS -o /dev/null -w "    HTTP %{http_code}\n" -H "If-None-Match: $ETAG" "$URL"
else
  echo "==> Skipping the conditional check: the asset returned $STATUS, not 200."
  echo "    Pass a real assetId (or -f <file>) to exercise the 200 path."
fi

echo
echo "==> Edge access log — upstream=- means the request never reached Express"
if command -v docker >/dev/null && docker compose ps --quiet edge >/dev/null 2>&1; then
  docker compose logs --tail=6 --no-log-prefix edge 2>/dev/null | grep "$ASSET_ID" || \
    docker compose logs --tail=6 edge
else
  echo "    (docker compose not available here — run:"
  echo "     docker compose logs --tail=10 edge )"
fi
