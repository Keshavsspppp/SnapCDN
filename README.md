# SnapCDN

**Live demo — [snap-cdn-kohl.vercel.app](https://snap-cdn-kohl.vercel.app)**
(client on Vercel), talking to the origin and edge at
[snapcdn.onrender.com](https://snapcdn.onrender.com) (Render).

> Both run on free tiers, so the API sleeps after 15 minutes idle. The first
> request can take 30–60 seconds while it wakes; everything after is normal
> speed.

`Node.js` · `Express 5` · `MongoDB` · `Cloudflare R2` · `sharp` · `Nginx` ·
`React 19` · `Clerk` · `Docker`

---

## What is this project?

SnapCDN is a self-hosted image CDN. You upload an original once, then ask for any
size or format you need through the URL:

```
/img/<assetId>?w=800&format=webp&q=75
```

The first request for that URL resizes and re-encodes the image, stores the
result, and serves it. Every request after is answered from cache. On the running
stack that is the difference between **1.6 s and 3 ms**.

Uploads are validated by their magic bytes, deduplicated by content hash, and
stored on Cloudflare R2. Delivery goes through an Express origin behind an Nginx
edge cache. Private images are supported through expiring HMAC-signed URLs, and a
dashboard reports cache hit ratios, bandwidth, and the latency gap between a hit
and a miss.

It is a working service and also a reference implementation — the interesting
parts are the caching layers and the reasoning behind each, which is documented
below rather than left implicit.

---

## Why should I use it?

**You never generate resized copies yourself.** No build step producing five
thumbnail sizes, no re-upload when a design changes. Ask for a different width
and it exists.

**You own the whole pipeline.** Your bucket, your database, your origin. Nothing
is billed per transformation, and no third party sees your images. R2 in
particular has no egress fees, which is the cost that usually makes self-hosting
images unattractive.

**The URL is the API.** `<img src="/img/abc?w=400&format=webp">` is the entire
integration. No SDK, no signing dance for public assets.

**Cache behaviour is observable, not assumed.** Every response carries
`X-Edge-Cache` and `X-Cache` headers saying which layer answered, and the
dashboard reports the hit ratio measured across both — including the edge hits
the application itself can never see.

### Where it stands honestly

This is a single-origin, single-edge deployment. It is a good fit for a personal
project, a portfolio piece, an internal tool, or as a starting point you intend
to extend. It is **not** a drop-in replacement for Cloudflare Images or imgix at
scale: purging is single-node, rate limits are per process, and there is no
automated test suite yet. Those gaps are listed concretely under
[Known limitations](#known-limitations) rather than glossed over.

---

## System architecture

Three tiers of request handling — client, edge, origin — over three backing
services the origin owns outright: MongoDB for metadata, R2 for bytes, Clerk for
identity.

```
                  ┌─────────────────────────────────┐
                  │            BROWSER              │
                  │  React SPA        <img src=…>   │
                  │  Bearer <jwt>     no auth hdr   │
                  └───────┬─────────────────┬───────┘
                          │ /api/*          │ /img/:id?w=&h=&format=&q=
                          │ (authed)        │ (open — the CDN surface)
                          ▼                 ▼
  ┌──────────────────────────────────────────────────────────────────┐
  │  EDGE — Nginx proxy_cache                                        │
  │                                                                  │
  │   location /             location /img/                          │
  │   └ proxy_cache off      ├ key = scheme+method+host+uri+args     │
  │     (uploads, API)       ├ proxy_cache_lock      stampede guard  │
  │                          ├ proxy_cache_revalidate                │
  │                          └ proxy_cache_use_stale                 │
  │                                                                  │
  │   No proxy_cache_valid, no proxy_ignore_headers — lifetime comes │
  │   only from the origin's Cache-Control.                          │
  └──────────┬─────────────────────────────────────────▲─────────────┘
             │ forwarded only on a MISS                │ access.log
             ▼                                         │
  ┌──────────────────────────────────────────────────────────────────┐
  │  ORIGIN — Express 5 (ESM) on Node 20                             │
  │  routes ▸ middleware ▸ controllers ▸ services ▸ models           │
  │                                                                  │
  │  owner.js      the entire trust boundary (Clerk userId→ownerId)  │
  │  rateLimit     per-IP caps on uploads and /img                   │
  │  singleflight  one transform per cold key                        │
  │  edgeLogIngester  recovers edge hits from Nginx's log            │
  └───┬──────────────┬─────────────────┬──────────────┬──────────────┘
      ▼              ▼                 ▼              ▼
  ┌────────┐   ┌────────────┐   ┌─────────────┐   ┌────────┐
  │ sharp  │   │  MongoDB   │   │ Cloudflare  │   │ Clerk  │
  │ resize │   │ Asset      │   │     R2      │   │ verify │
  │ encode │   │ Variant    │   │ originals/  │   │ server │
  │        │   │ RequestLog │   │ variants/   │   │ -side  │
  └────────┘   └────────────┘   └─────────────┘   └────────┘
```

### Data model

```
Asset ── originals, soft-deleted
  assetId uuid · ownerId (Clerk) · contentHash sha256 · originalKey
  mimeType · sizeBytes · width · height · isPrivate · status
  ◇ unique partial { ownerId, contentHash } where status:'active'
      serves the dedupe lookup AND settles the concurrent-upload race

      │ one asset, many renditions — cascade purged on delete
      ▼

Variant ── renditions, hard-deleted (fully regenerable)
  assetId → Asset.assetId
  transformHash  sha256(canonical params)[0..16]
  storageKey · mimeType · sizeBytes · hitCount · lastAccessedAt
  ◇ unique { assetId, transformHash }

RequestLog ── one row per delivery, 30d TTL index
  assetId · transformHash · bytesServed · latencyMs · timestamp
  cacheResult  EDGE_HIT | ORIGIN_HIT | MISS      ← cost, not layer
```

`transformHash` is the variant's identity, its cache key, and its ETag at once —
valid only because originals are immutable, which makes `assetId` + params
deterministic.

### Code layering

```
routes/       mount paths, attach middleware, nothing else
   ▼
middleware/   owner (trust boundary) · rateLimit · upload · errorHandler
   ▼
controllers/  parse HTTP in, shape HTTP out, set headers
   ▼
services/     all the logic — callable with no request object
   ▼
models/       persistence and indexes only
```

Services never touch `req` or `res`, which is what makes `assetService` usable
from `scripts/seed-demo-data.mjs` and from a future ingest worker without faking
a request.

### Deployment topology

```
Local  ── docker compose up
   :8090 ──► edge (nginx) ──► api (node) ──► mongo
                  └── shared volumes: edge-cache, edge-logs ──┘

Production
   Browser ──► Vercel   static React build
           └─► Render   one container: nginx ──► node ──► sharp
                                          ├──► MongoDB Atlas
                                          └──► Cloudflare R2
```

A Render disk attaches to a single service, so Nginx and Express share one
container rather than one volume — which keeps edge caching, purging, and
edge-hit analytics working, and removes the uid alignment compose needs.

---

## How does it work?

### The delivery path

```
 ①  Browser cache        immutable → no request at all
 ②  Nginx proxy_cache    HIT → answered from disk, origin never contacted
 ③  Express /img/:id     rate limit → validate params → load asset
                         private? owner session, else signed URL
 ④  Variant lookup       { assetId, transformHash } → HIT: stream from R2
 ⑤  singleflight         concurrent callers join one promise
                         R2 read → sharp → R2 write → Variant.create()
 ⑥  Respond              ETag: "<transformHash>", immutable, X-Cache: MISS
                         res.on('finish') → RequestLog
```

Params are validated *before* the DB lookup, so a malformed request is a 400
whether or not the asset exists. On a MISS the freshly encoded buffer is returned
with the record, so the origin serves what it just produced instead of reading it
back.

### Three caches, each answering a different question

| Layer | Question | On a hit | Invalidated by |
| --- | --- | --- | --- |
| Browser | "do I have these bytes?" | no request | `max-age` expiry |
| Nginx edge | "have I served this URL?" | origin, Mongo, R2, sharp all idle | origin unlinking the cache file |
| Variant store | "has this rendition existed?" | one R2 read, no sharp | purge / delete |

An edge miss is cheap when the variant store hits — eviction costs a byte range
from R2, not a re-encode. That is why the origin keeps its own cache rather than
trusting the edge to be the only one.

Because Nginx sets no TTLs of its own, private assets sent as `private, no-store`
are **never written to disk**, without the edge needing any concept of ownership.
Errors are uncacheable for the same reason: the cache key does not include the
caller, so authorization outcomes must not be storable.

### Uploads

Magic bytes decide the file type — never `Content-Type`, never the filename, both
of which are attacker-controlled. Then the header is parsed a *second* time for
real dimensions, because the first check is a short prefix match that a text file
beginning `GIF` sails straight through. Delivery also sets
`X-Content-Type-Options: nosniff`, which is what actually stops a browser
reinterpreting a crafted `image/gif` as HTML. SVG is excluded by design: no magic
number, and an active document format rather than a bitmap.

Bytes are then hashed with sha256. An identical hash for the same owner returns
the existing asset instead of writing again, with a unique partial index both
serving that lookup and settling the race when two identical uploads land
together.

**Dedupe tightens visibility, never loosens it.** Matching on bytes alone meant an
`isPrivate=true` upload could return an existing *public* asset. Now a private
upload that dedupes onto a public asset flips it to private and purges every
cached copy — anything cached while it was public carries a year of `max-age` and
would keep being served.

### Invalidation

Open-source Nginx has no purge directive, so the origin deletes cache files
itself — walking the cache directory, reading the plaintext `KEY:` line in each
file's header, and unlinking any containing `/img/<assetId>`.

Scanning rather than computing the filename is deliberate: the cache key holds
the *raw* query string, so `?w=300&format=webp` and `?format=webp&w=300` are
separate entries and enumerating the permutations is impossible.

### Analytics, and the blind-spot problem

> **The origin cannot see its own cache hits.** An edge hit is answered by Nginx
> from disk and never reaches Express. The most common request is the one the
> application is blindest to — an application-only log would report a hit ratio
> near zero and call it accurate.

So rows come from two non-overlapping sources: Express writes `ORIGIN_HIT` and
`MISS` on `res.finish`, while a poller tails Nginx's access log for `cache=HIT`
lines and writes `EDGE_HIT`. The ingester re-derives the transform hash with the
same parser the delivery path uses, so edge rows join cleanly against variants.

Measured on real traffic: **edge hit 0.8 ms · origin hit 86 ms · miss 685 ms.**

### Security decisions worth knowing

Every untrusted input has exactly one gatekeeper.

| Input | Gatekeeper |
| --- | --- |
| identity | `middleware/owner.js` — Clerk-verified `userId`, no fallback owner |
| file type | `imageService.js` — magic bytes, then a second header parse |
| transforms | `transformService.js` — allowlist and range, else 400 |
| private URLs | `signingService.js` — HMAC over id + params + expiry |
| client IP | `trust proxy` as an exact hop count + edge overwrites XFF |

`owner.js` is the only place identity is established, so it is the whole of the
trust boundary.

**`trust proxy` is an exact hop count, never `true`.** With `true`, Express takes
the leftmost `X-Forwarded-For` entry, which the client writes, so a caller can
rotate that header for unlimited rate-limit buckets. During testing, spoofing it
straight at the origin returned `201` while the real IP sat on `429`. The edge
overwriting `X-Forwarded-For` is the other half — with either missing, the limits
evaporate.

**Private assets return `404` with no signature at all** — identical to an unknown
id — and `403` for a signature that is present but wrong or expired. A flat `403`
would make the endpoint an existence oracle.

**Stampede protection runs at both layers.** A single-flight map collapses
concurrent requests for the same uncached variant onto one promise;
`proxy_cache_lock` does the same at the edge. Ten simultaneous requests for one
cold image produce one transform, not ten.

---

## How do I run it?

### Prerequisites

Node 20.19+, a MongoDB database, a Cloudflare R2 bucket, and a
[Clerk](https://clerk.com) application. The API will not start without Clerk's
keys — there is deliberately no anonymous fallback.

### Configure

```bash
cp .env.example .env
```

Fill in `MONGO_URI`, the four `R2_*` values, both Clerk keys, and generate a
signing secret:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

> **Never put `NODE_ENV` in the root `.env`.** Vite reads that file, and a
> `NODE_ENV=development` line makes `vite build` emit React's development build.
> `client/vite.config.js` fails the build if it finds one.

### Run

Two processes, no edge cache in front:

```bash
npm --prefix server install && npm --prefix client install
npm --prefix server run dev
npm --prefix client run dev
```

API on `:8787`, UI on `:5173`, with the Vite proxy handling `/api` and `/img`.

Or the full stack including Nginx and MongoDB:

```bash
docker compose up --build
```

Entry point is the edge on `:8090`. The origin is also published on `:8787` so
you can hit the same path on both and diff the headers — that comparison is the
whole demonstration.

### Verify the cache

```bash
bash scripts/verify-edge-cache.sh -f photo.jpg
```

Uploads, requests one transform URL three times, and prints the headers plus the
edge access log. The decisive signal is `upstream=-` in that log — it means no
origin connection was made at all.

### Fill the dashboard

```bash
node scripts/seed-demo-data.mjs
```

Drives real traffic through the public API. Add `--backfill` for 48h of synthetic
history so the time series has a shape; those rows are tagged `synthetic: true`.

### Deploy

Client on Vercel, everything else in one Render container. Free tier on both,
plus MongoDB Atlas, R2 and Clerk free tiers.

**Render** — use **New → Blueprint** and [render.yaml](render.yaml) pins
everything. By hand instead:

| Setting | Value |
| --- | --- |
| Language | `Docker` |
| Dockerfile Path | `render/Dockerfile` |
| Docker Build Context Directory | `.` |
| Root Directory | *leave empty* |
| Health Check Path | `/health` |

The build context must be the repo root — the Dockerfile copies from `server/`.

| Env var | Value |
| --- | --- |
| `MONGO_URI` | Atlas string, including `/cdn` before the `?` |
| `R2_ACCOUNT_ID` | the bare 32-char id, not the full endpoint URL |
| `R2_ACCESS_KEY_ID` · `R2_SECRET_ACCESS_KEY` · `R2_BUCKET` | from Cloudflare |
| `CLERK_SECRET_KEY` | `sk_live_…` |
| `VITE_CLERK_PUBLISHABLE_KEY` | `pk_live_…` |
| `URL_SIGNING_SECRET` | freshly generated |
| `PUBLIC_BASE_URL` | `https://<service>.onrender.com` |
| `CORS_ORIGIN` | the Vercel URL exactly — scheme included, no trailing slash |

**Do not set** `PORT`, `NODE_ENV`, `EDGE_CACHE_DIR`, `EDGE_ACCESS_LOG` or
`TRUST_PROXY_HOPS`. Render injects the first and `render/start.sh` hands it to
Nginx while moving the origin to a private port; the rest are baked into the
image. `TRUST_PROXY_HOPS=2` matters — Render's proxy sits in front of Nginx, so
lowering it collapses every caller into one rate-limit bucket.

**Vercel** — import the same repo and accept the defaults;
[vercel.json](vercel.json) supplies the build command, output directory and SPA
routing. **Root Directory must stay at the repo root**, not `client/`. Set
`VITE_CLERK_PUBLISHABLE_KEY` (same value as Render) and `VITE_API_BASE_URL`
(`https://<service>.onrender.com`). Both are inlined at build time, so changing
either needs a redeploy.

On the free tier the Render service sleeps after 15 minutes idle and takes
30–60 s to wake, and the edge cache is ephemeral — a redeploy empties it. The
variant cache in R2 is unaffected, so a cold edge still avoids re-running sharp.

### API reference

Every `/api/*` endpoint requires a Clerk session (`Authorization: Bearer <token>`,
else `401`). `/img/:id` stays open — it is the CDN surface, and an `<img>` tag
cannot send an auth header.

| Endpoint | Purpose |
| --- | --- |
| `POST /api/assets` | Upload. `201`, or `200` with `deduped: true` |
| `GET /img/:id` | Stream the original. `ETag`, `HEAD` and 304 supported |
| `GET /img/:id?w=&h=&format=&q=` | Transform. `w`/`h` 1–4000, `format` jpeg\|png\|webp\|avif, `q` 1–100 |
| `POST /api/assets/:id/purge` | Drop variants and cached edge entries, keep the asset |
| `DELETE /api/assets/:id` | Soft-delete, remove from R2, full purge |
| `POST /api/assets/:id/sign` | Signed URL for a private asset |
| `GET /api/assets/usage` | Bytes against the owner's quota |
| `GET /api/stats?window=1h\|24h\|7d\|30d` | Everything the dashboard renders |
| `GET /health` | Liveness plus Mongo connection state |

```bash
curl -F "file=@photo.jpg" -H "Authorization: Bearer <token>" \
  https://<host>/api/assets

curl -D- -o out.webp "https://<host>/img/<assetId>?w=800&format=webp&q=75"
```

Resizing uses `fit: inside` — aspect preserved, never cropped, never upscaled
past the original. Malformed params are a `400` rather than a silent fallback, so
a typo'd `?w=800px` does not quietly bill you for the full-size image.
Unrecognised params like `?utm_source=` are ignored and do not fragment the cache.

---

## How can I contribute?

Issues and pull requests are welcome. A few things specific to this repo will
make a change land smoothly.

### Respect the layering

Controllers translate HTTP; services hold the logic and must be callable without
a request object; models only persist. If you find yourself importing `req` into
a service, the logic belongs in a controller — or the controller is doing too
much. This is what keeps `assetService` usable from scripts.

### Verify by hand, and say what you ran

There is no automated test suite yet, so changes are verified manually. Two
scripts do most of the work:

```bash
bash scripts/verify-edge-cache.sh -f photo.jpg   # cache behaviour, MISS → HIT
node scripts/seed-demo-data.mjs                  # dashboard, real traffic
```

Anything touching the edge, purging, or analytics **must** be tested against the
full Docker stack, not the bare origin — those three features only exist when
Nginx is in front:

```bash
docker compose up --build
```

Include what you ran and what you saw in the PR description. That is the closest
thing to a test report this project currently has.

### Match the comment style

Comments here explain *why*, not *what* — most of them record the bug or the
trade-off behind a decision, so the next person does not undo it. If your change
resolves a non-obvious choice, write that down the same way.

### Most wanted

In rough priority order, and each is scoped so it can land independently:

1. **An automated test suite.** The honest first answer. The bug that best argues
   for it was found by accident — a throwaway script uploaded the same bytes
   twice and exposed that dedupe ignored the `isPrivate` flag.
2. **A shared store (Redis)** for rate limits, single-flight and the log-tail
   offset, so those guarantees survive more than one instance. The interfaces are
   deliberately shaped to keep that swap contained.
3. **LRU eviction of variants**, using the `hitCount` and `lastAccessedAt`
   already recorded on every one — nothing consumes them yet.
4. **An asset browser** — there is no endpoint to list your own uploads, so the
   UI can only show what you just uploaded.
5. **Purge fan-out** across multiple edges, and moving edge-hit ingestion from a
   tailed file to syslog, which removes the log growth, the offset tracking and
   the rotation problem together.

### Before you open a PR

- Run `npm --prefix client run build` if you touched the client — the build fails
  on a stray `NODE_ENV` and on a few other guards, and catching that locally is
  faster than in CI.
- Keep secrets out. `.env` is gitignored; `.env.example` is the tracked template
  and should be updated when you add a variable.
- One concern per PR. The caching, auth, and analytics paths are independent
  enough that mixed changes are hard to review together.

---

## Known limitations

- **Purging is single-node.** One origin unlinking from one mounted cache volume.
  Several edges would need fan-out.
- **A purge is O(cache size)** — it walks every cached file. Fine at this scale.
- **Query param order fragments the edge cache.** One variant at the origin, two
  entries at the edge, because Nginx cannot sort args without Lua.
- **Rate limits are per process and per IP.** In-memory, so replicas multiply the
  allowance and NAT'd users share a bucket.
- **Signed URLs cannot be revoked individually.** Rotating the secret invalidates
  every outstanding link at once. Keep TTLs short.
- **The variant cache never evicts.** `hitCount` and `lastAccessedAt` are
  recorded for exactly this reason, but nothing consumes them yet.
- **A malicious client can inflate storage**, since any in-range `w`/`h` mints a
  new variant against a public asset. A real deployment wants signed URLs for
  every rendition, or an allowlist of preset sizes.
- **The ingester is one reader.** Two replicas tailing the same log would
  double-count, and edge hits written while the origin is down are lost.
- **Animated GIFs flatten to their first frame when transformed.** The
  untransformed original still serves the full animation.
- **No asset browser**, and **no automated tests**. Both are listed above as the
  most wanted contributions.
