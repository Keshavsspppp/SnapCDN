# Getting started

A practical walkthrough: from a fresh clone to uploading an image, transforming
it, and watching the analytics dashboard.

For *why* it is built this way, see [README.md](README.md). This file is only
about getting it running.

---

## 1. What you need

| | |
| --- | --- |
| **Node.js 20.19+** | `node --version` |
| **A MongoDB** | local, or a free MongoDB Atlas cluster |
| **A Cloudflare R2 bucket** | free tier is plenty |
| **Docker Desktop** | optional, but it is the easiest way to run everything |

Docker gives you MongoDB and the Nginx edge cache without installing either.
Without it you can still run the API and UI, just with no edge cache in front.

---

## 2. Get your R2 credentials

1. Cloudflare dashboard → **R2** → **Create bucket**. Name it `cdn-assets`.
2. **R2** → **Manage API Tokens** → **Create API token**, permission
   **Object Read & Write**, scoped to that bucket.
3. Copy the **Access Key ID** and **Secret Access Key**. The secret is shown once.
4. Find your **Account ID** on the R2 overview page.

> **The single most common setup mistake.** The R2 page shows an endpoint like
> `https://a1b2c3….r2.cloudflarestorage.com/cdn-assets`. `R2_ACCOUNT_ID` is
> **only the 32-character id** — `a1b2c3…` — not the whole URL. Pasting the URL
> produces a nonsense endpoint and every upload fails. Also check for trailing
> spaces: they silently break request signing.
>
> A correct value is exactly 32 hex characters. Check yours:
> ```bash
> grep '^R2_ACCOUNT_ID=' .env | cut -d= -f2 | tr -d '\n' | wc -c
> ```

The bucket stays private. Images are served through this API, never from a
public bucket URL.

---

## 3. Configure

```bash
cp .env.example .env
```

Open `.env` and fill in six values:

| Variable | Example |
| --- | --- |
| `MONGO_URI` | `mongodb://127.0.0.1:27017/cdn` or your Atlas string |
| `R2_ACCOUNT_ID` | the 32-char id from step 2 |
| `R2_ACCESS_KEY_ID` | from step 2 |
| `R2_SECRET_ACCESS_KEY` | from step 2 |
| `R2_BUCKET` | `cdn-assets` |
| `URL_SIGNING_SECRET` | generate one, below |
| `CLERK_SECRET_KEY` | `sk_test_…` — see below |
| `VITE_CLERK_PUBLISHABLE_KEY` | `pk_test_…` — see below |

**Clerk keys.** Sign up free at [clerk.com](https://clerk.com), create an
application, then open **API Keys** in the dashboard and copy both. Use the
`_test_` pair for local development. Both are required — the server needs the
publishable key too, and refuses to start without either.

Generate the signing secret — the server refuses to start without it, because
there is no safe default for a signing key:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Everything else in `.env` has a working default.

> **Never add `NODE_ENV` to this file.** Vite reads it, and a
> `NODE_ENV=development` line makes the production build ship React's
> development build — about twice the size and much slower. The build fails on
> purpose if it finds one. If you need to set it, put it in `server/.env`, which
> Vite never reads.

If you are using Docker, MongoDB comes with it — leave `MONGO_URI` as the
default and the compose file overrides it automatically.

---

## 4. Run it

### Option A — everything in Docker (recommended)

Start Docker Desktop first, then:

```bash
docker compose up --build
```

That runs MongoDB, the API, and the Nginx edge cache together.

| Service | URL | What it is |
| --- | --- | --- |
| Edge | <http://localhost:8090> | **use this** — the cache sits here |
| Origin | <http://localhost:8787> | the API directly, for comparison |
| MongoDB | internal | not exposed |

In a second terminal, start the UI:

```bash
npm --prefix client run dev
```

Open <http://localhost:5173>. On startup it prints which API it is proxying to:

```
  ➜  API proxy:  http://localhost:8090
```

That comes from `VITE_DEV_API_TARGET` in `.env`. Point it at `:8090` (the edge)
to see edge cache hits, or `:8787` to talk to the origin directly. Set it in
`.env` rather than as a shell variable — `VAR=x npm run dev` is bash syntax and
fails in PowerShell.

Stop with `docker compose down`, or `docker compose down -v` to also wipe the
database and the cache.

### Option B — no Docker

You need your own MongoDB running. Two terminals:

```bash
npm --prefix server install && npm --prefix server run dev
```

```bash
npm --prefix client install && npm --prefix client run dev
```

API on <http://localhost:8787>, UI on <http://localhost:5173>. There is no edge
cache in this mode, so the dashboard will show `Edge = direct` and only
origin-side cache hits.

---

## 5. Upload your first image

**In the browser:** open <http://localhost:5173> and sign in — everything except
public image URLs requires an account. Then drag an image onto the dropzone. You
get back a URL, and the transform playground appears underneath.

**With curl:** the API needs a Clerk session token, so grab one from the browser
console while signed in:

```js
await window.Clerk.session.getToken()
```

```bash
curl -F "file=@photo.jpg" -H "Authorization: Bearer <token>" \
  http://localhost:8090/api/assets
```

Tokens are short-lived, so re-copy it if you start getting `401`.

```json
{
  "assetId": "0d9c9b7e-8d1c-4a1c-9f6a-4a0f2b7e1c33",
  "url": "http://localhost:8090/img/0d9c9b7e-...",
  "mimeType": "image/jpeg",
  "width": 1600, "height": 900,
  "deduped": false
}
```

Upload the same file twice and the second returns `"deduped": true` with the
same id — identical bytes are never stored twice.

Assets belong to the Clerk user who uploaded them. Only that user can transform,
sign, purge or delete them — but public image URLs work for anyone, with no
sign-in, which is what makes this a CDN.

---

## 6. Transform it

Add query params to the image URL:

```bash
curl -o out.webp "http://localhost:8090/img/<assetId>?w=800&format=webp&q=75"
```

| Param | Range | Notes |
| --- | --- | --- |
| `w` | 1–4000 | width; omit for auto |
| `h` | 1–4000 | height; omit for auto |
| `format` | `jpeg` `png` `webp` `avif` | omit to keep the original format |
| `q` | 1–100 | only valid together with `format` |

Aspect ratio is always preserved and images are never enlarged, so `?w=4000` on
a 500px image gives you 500px back.

Watch the caching by requesting the same URL twice:

```bash
curl -sI "http://localhost:8090/img/<assetId>?w=400&format=webp" | grep -i x-
```

First request `X-Edge-Cache: MISS`, second `HIT`. Easier still: use the sliders
in the playground and watch the **Edge** and **Origin** badges change.

---

## 7. Private images and signed URLs

Upload something private:

```bash
curl -F "file=@secret.jpg" -F "isPrivate=true" -H "Authorization: Bearer <token>" \
  http://localhost:8090/api/assets
```

Requesting it without credentials returns `404` — deliberately the same as an id
that does not exist, so private ids cannot be discovered by probing.

Create a shareable link that expires:

```bash
curl -X POST -H "Authorization: Bearer <token>" -H "Content-Type: application/json" \
  -d '{"w":600,"format":"webp","expiresIn":300}' \
  http://localhost:8090/api/assets/<assetId>/sign
```

The returned URL works for 5 minutes. The signature covers the transform params,
so editing `w=600` to `w=2000` invalidates it. Private images are never stored
in the edge cache.

---

## 8. The analytics dashboard

Click **Analytics** in the header, or go to <http://localhost:5173/#analytics>.

A fresh install has no traffic, so it will be empty. Generate some:

```bash
node scripts/seed-demo-data.mjs
```

This uploads a few images and makes real requests against them. Wait about 5
seconds — edge hits are read from Nginx's log on a timer — then pick the **1h**
window.

For a dashboard that looks like a real service (a full 24h line chart):

```bash
node scripts/seed-demo-data.mjs --backfill
```

`--backfill` adds 48 hours of **synthetic** history so the time-series chart has
a shape. Those rows are generated, not real traffic — worth saying so if you are
demoing it. Remove them at any time:

```bash
docker compose exec -T mongo mongosh cdn --quiet --eval 'db.requestlogs.deleteMany({ synthetic: true })'
```

The seeder makes about 145 image requests, and the default limit is 200 per hour
per IP. Running it twice in an hour will hit that limit and the script will stop
and tell you. To seed repeatedly, raise the caps:

```bash
RATE_LIMIT_TRANSFORMS_PER_HOUR=2000 RATE_LIMIT_UPLOADS_PER_HOUR=200 docker compose up -d api
```

---

## 9. Everyday commands

**Delete an asset** — removes the original, every transform, and every cached
copy at the edge:

```bash
curl -X DELETE -H "Authorization: Bearer <token>" http://localhost:8090/api/assets/<assetId>
```

**Clear transforms but keep the image** (useful after changing settings):

```bash
curl -X POST -H "Authorization: Bearer <token>" http://localhost:8090/api/assets/<assetId>/purge
```

**Check your storage use** — the default quota is 500MB per owner:

```bash
curl -H "Authorization: Bearer <token>" http://localhost:8090/api/assets/usage
```

**Prove the cache is working:**

```bash
bash scripts/verify-edge-cache.sh -f photo.jpg
```

It uploads, requests the same URL three times, and prints the edge log. Lines
showing `upstream=-` never reached the API at all.

**Watch the logs:**

```bash
docker compose logs -f api    # transforms, purges, log ingestion
docker compose logs -f edge   # every request, with its cache result
```

---

## 10. When something goes wrong

**`Missing required environment variable R2_ACCOUNT_ID`**
`.env` is missing or incomplete. Copy `.env.example` and fill in the six values
from step 3.

**Uploads fail with a signature or endpoint error**
Almost always `R2_ACCOUNT_ID`. It must be the 32-character id on its own, not
the full `https://….r2.cloudflarestorage.com/…` URL, and none of the R2 values
may have trailing spaces. See the warning in step 2.

**`Remove the NODE_ENV line from the root .env`**
Exactly what it says — delete that line from `.env`. It is a guard against
shipping a development React build.

**`docker compose` says it cannot connect to the Docker daemon**
Docker Desktop is not running. Start it and wait for the whale icon to settle.

**The API container starts then exits**
Check `docker compose logs api`. Nearly always a missing or malformed value in
`.env`.

**Port already in use**
Something else holds the port. Change it in `.env`: `EDGE_PORT`, `ORIGIN_PORT`.
The API deliberately avoids 8080 because Apache and XAMPP commonly sit there.

**The dashboard is empty**
No traffic recorded yet. Run the seeder (step 8), give it ~5 seconds, and choose
the **1h** window — a few minutes of traffic will not fill a 24h chart.

**The dashboard shows `Edge = direct`**
The UI is talking to the origin instead of the edge. Set
`VITE_DEV_API_TARGET=http://localhost:8090` in `.env` and restart the dev
server — it prints the target it is using on startup. Or you are running
without Docker, where there is no edge at all.

**`VITE_DEV_API_TARGET=... : The term ... is not recognized`** (PowerShell)
`VAR=value command` is bash syntax. Put the value in `.env` instead, which works
in every shell. If you do want it inline for one run, PowerShell needs:
```powershell
$env:VITE_DEV_API_TARGET="http://localhost:8090"; npm --prefix client run dev
```

**`504 (Outdated Optimize Dep)` or `Failed to fetch dynamically imported module`**
Vite's dependency cache went stale — usually after `vite.config.js` or a
dependency changed while the dev server was running. Stop it and clear the
cache:
```bash
rm -rf client/node_modules/.vite && npm --prefix client run dev
```
The Analytics view is loaded lazily, so this shows up when you first open it.
The app now catches this and offers a Reload button rather than going blank.

**`429 Too Many Requests`**
Per-IP rate limits: 20 uploads and 200 image requests per hour. Raise them with
`RATE_LIMIT_UPLOADS_PER_HOUR` and `RATE_LIMIT_TRANSFORMS_PER_HOUR`.

**Images fail with `415 Unsupported Media Type`**
File types are checked by reading the actual bytes, not the filename. Renaming
a `.txt` to `.jpg` will not work — that is the point. SVG is rejected on
purpose.

---

## 11. What is and is not protected

Authentication is Clerk, verified on the server. Assets belong to the Clerk user
who uploaded them.

| Surface | Who can reach it |
| --- | --- |
| Upload, delete, purge, sign, usage, stats | signed-in users only |
| `GET /img/:id` — public asset | anyone, no sign-in — this is the CDN |
| `GET /img/:id` — private asset | the owner, or anyone with a signed URL |

Assets belong to the Clerk user who uploaded them, and one user cannot touch
another's: delete, purge and sign all return `403` for someone else's asset.
The analytics dashboard is scoped the same way — you only ever see your own
traffic and storage.

Two things to know before deploying:

- **Do not expose port 8787.** The origin trusts `X-Forwarded-For` from its
  proxy, so anything reaching it directly can forge a client IP and escape the
  rate limits. Publish only the edge (`8090`). `docker-compose.yml` already
  binds 8787 to loopback.
- **Use production Clerk keys and a fresh `URL_SIGNING_SECRET`** for a real
  deployment, and set `CORS_ORIGIN` to your actual domain.

---

## Where to go next

- [README.md](README.md) — architecture, design decisions, and the reasoning
  behind the caching layers
- `README.md` → *How the caching flow works* — the three-cache model
- `README.md` → *Analytics* — why edge cache hits are hard to measure
- `README.md` → *Known limitations* — an honest list of what is not solved
