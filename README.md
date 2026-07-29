# SnapCDN

A CDN-backed image delivery service. Uploads are validated by their magic bytes,
deduplicated by content hash, stored on Cloudflare R2, and streamed back through
an Express origin — resized and re-encoded on demand, with each rendition stored
as a variant and served from a self-hosted Nginx edge cache.

Ask for `?w=800&format=webp` and the first request builds it; every request
after is served from cache. Measured on the running stack, that is the
difference between **1.6 s and 3 ms**.

`Node.js` · `Express 5` · `MongoDB` · `Cloudflare R2` · `sharp` · `Nginx` ·
`React 19` · `Clerk` · `Docker`

**Live demo:** [https://snap-cdn-kohl.vercel.app/](https://snap-cdn-kohl.vercel.app/)
(client, Vercel) — talks to the API at
[https://snapcdn.onrender.com](https://snapcdn.onrender.com) (origin + edge,
Render). First request against the Render instance may be slow if the service
is spinning up from idle.

**What it demonstrates —** three independent cache layers and the reasoning
behind each, cache invalidation without a purge directive, stampede protection
at two levels, magic-byte upload validation, HMAC-signed URLs for private
assets, and an analytics pipeline that measures cache hits the application
itself can never see.

> **New here?** [GETTING_STARTED.md](GETTING_STARTED.md) is the step-by-step
> walkthrough — setup, first upload, transforms, the dashboard, and
> troubleshooting. This file covers architecture and the reasoning behind it.
>
> **Deploying?** [DEPLOY_VERCEL_RENDER.md](DEPLOY_VERCEL_RENDER.md) — client on
> Vercel, everything else in one Render container. This is exactly how the
> live demo above is deployed.

---

## How to use it

Open the app and sign in — accounts are handled by Clerk, and everything you
upload belongs to you. Drag any image onto the box on the **Upload** tab. It is
checked, stored, and handed back as a permanent URL you can paste anywhere.

Under that URL sits the **transform playground**. Drag the width or height
sliders, pick a format like WebP or AVIF, nudge the quality, and the preview
updates live. The URL above it changes as you go — that URL *is* the API, so
whatever you see is exactly what you get by putting it in an `<img>` tag. You
never upload a resized copy; you just ask for a different size and the server
makes it once, then remembers it.

The row under the preview is the interesting part. **Edge** and **Origin** show
where the image came from: the first time you ask for a size it says `MISS`,
because the server had to actually resize it. Ask again and it flips to `HIT` —
now it is being served straight from cache, and the round-trip time drops
sharply. That is the whole point of the project, visible in one number.

The **Analytics** tab shows what that saves you over time: how often the cache
answered instead of doing work, how much traffic it served, which images are
most requested, and how much slower a miss is than a hit. You only ever see your
own images and your own traffic.

Two things worth knowing. Public image URLs work for anyone, with no sign-in —
that is what makes this a CDN rather than a private file locker. If you want an
image kept private, upload it as private and generate a **signed URL** when you
want to share it: that link expires, and it only works for the exact size it was
created for.

---

## Status

| Stage | Scope                                                              | State       |
| ----- | ------------------------------------------------------------------ | ----------- |
| 1     | Upload, magic-byte validation, sha256 dedupe, deliver, soft delete  | done        |
| 2     | On-the-fly transforms, stored variants, single-flight               | done        |
| 3     | Nginx edge cache, Docker stack, cache verification                  | done        |
| 4     | Edge purge, signed private URLs, rate limits, storage quotas         | done        |
| 5     | Request logging and the analytics dashboard                          | done        |
| 6     | Clerk authentication and per-owner authorization                     | done        |
| 7     | Deployment — Vercel + Render, and a self-hosted VPS path              | done — [live](https://snap-cdn-kohl.vercel.app/) |

---

## System architecture

SnapCDN is three tiers of request handling — client, edge, origin — over three
backing services the origin owns outright: MongoDB for metadata, Cloudflare R2
for bytes, Clerk for identity. Everything below expands one of those.

### Component topology

```
                         ┌───────────────────────────────────┐
                         │             BROWSER               │
                         │                                   │
                         │  React 19 SPA        <img src=…>  │
                         │  Bearer <clerk jwt>  no auth hdr  │
                         └────────┬─────────────────┬────────┘
                                  │ /api/*          │ /img/:id?w=&h=&format=&q=
                                  │ (JSON, authed)  │ (open — the CDN surface)
                                  ▼                 ▼
  ┌──────────────────────────────────────────────────────────────────────────┐
  │  EDGE — Nginx  proxy_cache                                   :8090 / :80 │
  │                                                                          │
  │   location /              location /img/                                 │
  │   ├ proxy_cache off       ├ proxy_cache img_cache   (2g, inactive 30d)   │
  │   ├ request buffering off ├ key = $scheme$method$host$uri$is_args$args   │
  │   └ X-Edge-Cache: BYPASS  ├ proxy_cache_lock       (stampede guard)      │
  │                           ├ proxy_cache_revalidate (304 on expiry)       │
  │                           ├ proxy_cache_use_stale  (+ background update) │
  │                           └ X-Edge-Cache: HIT | MISS | EXPIRED           │
  │                                                                          │
  │   No proxy_cache_valid, no proxy_ignore_headers — lifetime comes only    │
  │   from the origin's Cache-Control. That is what keeps private assets off │
  │   this disk without the edge knowing anything about ownership.           │
  └───────────┬──────────────────────────────────────────────────▲───────────┘
              │ forwarded only on a MISS                         │ access.log
              │ X-Forwarded-For: $remote_addr (overwritten)      │ (shared vol)
              ▼                                                  │
  ┌───────────────────────────────────────────────────────────────┴──────────┐
  │  ORIGIN — Express 5 (ESM) on Node 20                             :8787   │
  │                                                                          │
  │   routes ▸ middleware ▸ controllers ▸ services ▸ models                  │
  │                                                                          │
  │   clerkSession + resolveOwner   the entire trust boundary                │
  │   rateLimit                     per-IP caps on uploads and /img          │
  │   upload (multer, memory)       10MB cap, buffered to hash and sniff     │
  │   singleflight                  one transform per cold key per process   │
  │   edgeLogIngester               polls the edge log for EDGE_HIT rows     │
  └───┬────────────────┬──────────────────┬──────────────────┬───────────────┘
      │                │                  │                  │
      ▼                ▼                  ▼                  ▼
 ┌─────────┐   ┌───────────────┐   ┌──────────────┐   ┌──────────────┐
 │  sharp  │   │    MongoDB    │   │ Cloudflare R2│   │    Clerk     │
 │ libvips │   │               │   │              │   │              │
 │ decode  │   │ Asset         │   │ originals/   │   │ session      │
 │ resize  │   │ Variant       │   │ variants/    │   │ tokens,      │
 │ encode  │   │ RequestLog    │   │ (private     │   │ verified     │
 │         │   │  (30d TTL)    │   │  bucket)     │   │  server-side │
 └─────────┘   └───────────────┘   └──────────────┘   └──────────────┘
```

### What each component owns

| Component | Owns | Deliberately does not |
| --- | --- | --- |
| **React SPA** | Upload UX, transform playground, dashboard rendering | Hold any secret — only `VITE_`-prefixed vars reach the bundle |
| **Nginx edge** | URL-keyed response cache, stampede locking, stale-while-revalidate, `X-Forwarded-For` normalization | Decide TTLs, know about owners, cache errors, cache `/api/*` |
| **Express origin** | Validation, dedupe, authorization, transforms, variant bookkeeping, purge, analytics | Buffer delivery bodies, trust `Content-Type`, trust client-supplied identity |
| **sharp** | Decode, EXIF rotate, resize `fit: inside`, re-encode | Upscale past the original's dimensions |
| **MongoDB** | Asset/Variant metadata, request logs, uniqueness constraints | Store image bytes |
| **Cloudflare R2** | Original bytes and every derived rendition | Serve traffic directly — the bucket stays private |
| **Clerk** | Issuing and signing session tokens | Authorize anything; the origin maps `userId` → `ownerId` itself |

### Delivery path — `GET /img/:id?w=800&format=webp`

The hot path, in the order the checks actually run.

```
 ①  Browser HTTP cache        Cache-Control: immutable → no request at all
     │ miss
 ②  Nginx  proxy_cache        key = full URL
     │ miss                   HIT → answered from disk, origin never contacted
     ▼
 ③  Express  /img/:id
     ├─ transformRateLimit     per-IP, counted only because it got this far
     ├─ isUuid(id)             malformed → 404
     ├─ parseTransformParams   → { w, h, format, q, canonical, hash } or 400
     │                           validated BEFORE the DB lookup
     ├─ getActiveAsset(id)     Mongo: { assetId, status: 'active' } → 404
     ├─ if asset.isPrivate     owner session? else assertValidSignature()
     │                           no sig → 404   bad/expired sig → 403
     ▼
 ④  Variant lookup            Mongo: { assetId, transformHash }
     │ found → X-Cache: HIT   stream from R2, recordHit(), done
     │ miss
     ▼
 ⑤  singleflight(assetId:hash)  concurrent callers join one promise
     ├─ re-check inside the flight (a queued caller must not redo the work)
     ├─ getObjectBuffer(originalKey)      R2 read, whole buffer — sharp needs it
     ├─ runTransform()                    rotate → resize → toFormat
     ├─ putObject(variants/<id>/<hash>)   R2 write
     └─ Variant.create()                  duplicate key → the winner's row
     ▼
 ⑥  Respond                   X-Cache: MISS, ETag: "<transformHash>",
                              Cache-Control: public, max-age=31536000, immutable
                              (private → private, no-store + Vary)
     └─ res.on('finish') → recordRequest({ cacheResult, latencyMs, bytes })
```

Two details that shape the whole path. The clock starts at request entry, not
at step ⑥, so a cold sharp encode is not reported as a millisecond. And on a
MISS the freshly encoded buffer is returned alongside the record, so the origin
serves the bytes it just produced instead of reading back what it wrote.

### Upload path — `POST /api/assets`

```
  multipart/form-data
     │
     ├─ requireOwner        no Clerk session → 401 (before anything is buffered)
     ├─ uploadRateLimit     per-IP → 429     (also before buffering)
     ├─ multer memory       > MAX_UPLOAD_BYTES → 413
     ▼
  inspectImage(buffer)
     ├─ file-type           magic bytes decide the type — never Content-Type,
     │                      never the filename extension
     ├─ allowlist check     not jpeg/png/webp/gif/avif → 415
     └─ image-size          parses the header for real dimensions → 415 / 413
                            (catches a text file that merely starts with "GIF")
     ▼
  sha256(buffer)
     ▼
  Asset.findOne({ ownerId, contentHash, status: 'active' })
     │ hit  → reconcileVisibility()  private upload onto a public asset
     │        escalates it and purges every cached copy → 200 { deduped: true }
     │ miss
     ▼
  assertWithinQuota()      after dedupe, so re-uploading bytes you hold is free
     ▼
  putObject(originals/<uuid>.<ext>)   R2
     ▼
  Asset.create()           unique partial index on { ownerId, contentHash }
     └─ duplicate key → delete the object just written, return the winner
     ▼
  201 { assetId, url, mimeType, sizeBytes, width, height, isPrivate }
```

### The three caches

They are independent and answer different questions. Being able to say which
one answered, and why, is most of what this project is for.

| Layer | Question it answers | Key | On a hit | Invalidated by |
| --- | --- | --- | --- | --- |
| Browser | "do I already have these bytes?" | URL | no request leaves the machine | `max-age` expiry only |
| Nginx edge | "have I served this exact URL?" | `$scheme$method$host$uri$args` | origin, Mongo, R2 and sharp all idle | origin unlinking the cache file |
| Variant store | "has this rendition ever been produced?" | `{ assetId, transformHash }` | one R2 read, no sharp | purge / delete |

A miss at the edge is cheap when the variant store hits — an eviction costs a
byte range from R2, not a re-encode. That is precisely why the origin keeps its
own cache instead of trusting the edge to be the only one.

### Data model

```
Asset ── originals, soft-deleted ─────────────────────────────────────
  assetId        uuid, unique
  ownerId        Clerk userId
  contentHash    sha256 — the dedupe key, and the original's ETag
  originalKey    r2: originals/<uuid>.<ext>
  mimeType, sizeBytes, width, height
  isPrivate      bool
  status         active | deleted

  ◇ unique partial { ownerId, contentHash } where status: 'active'
      serves the dedupe lookup AND settles the concurrent-upload race
  ◇ index { ownerId, status, createdAt }

        │
        │  one asset, many renditions — cascade purged on delete
        ▼

Variant ── renditions, hard-deleted ──────────────────────────────────
  assetId        → Asset.assetId
  transformHash  sha256(canonical)[0..16] — also the variant's ETag
  storageKey     r2: variants/<assetId>/<hash>.<ext>
  mimeType, sizeBytes, width, height
  hitCount, lastAccessedAt      recorded for a future LRU sweep

  ◇ unique { assetId, transformHash }  the cache lookup and the race guard
  ◇ index  { lastAccessedAt }

RequestLog ── one row per delivery ───────────────────────────────────
  assetId, transformHash        no ownerId — see below
  cacheResult    EDGE_HIT | ORIGIN_HIT | MISS      ← cost, not layer
  bytesServed, latencyMs, timestamp

  ◇ index { timestamp } TTL 30d — retention that means something
  ◇ index { assetId, timestamp }
```

`transformHash` is the load-bearing identifier: it is the variant's identity,
its cache key, and its ETag simultaneously. That triple duty is only valid
because originals are immutable, which makes `assetId` + params fully
deterministic.

Note what `RequestLog` does *not* carry: an owner. Edge-hit rows are recovered
from Nginx's access log, which has no idea who owns anything — so `/api/stats`
resolves the caller's asset ids first and filters on those.

### Trust boundaries

```
  ┌── untrusted ────────────────────────────────────────────────┐
  │  request body · Content-Type · filename · query params      │
  │  X-Forwarded-For · Authorization header · sig / exp         │
  └──────────────────────────┬──────────────────────────────────┘
                             │
     ┌───────────────────────┴────────────────────────┐
     │  crossings, each with exactly one gatekeeper   │
     ├────────────────────────────────────────────────┤
     │  identity      middleware/owner.js             │
     │                Clerk-verified userId → ownerId │
     │                no fallback owner, ever         │
     │  file type     services/imageService.js        │
     │                magic bytes, then header parse  │
     │  transforms    services/transformService.js    │
     │                allowlist + range, else 400     │
     │  private URLs  services/signingService.js      │
     │                HMAC over id + params + expiry  │
     │  client IP     app.js trust proxy = hop count  │
     │                + edge overwrites XFF           │
     └────────────────────────────────────────────────┘
```

`middleware/owner.js` is the only place identity is established, so it is the
whole of the trust boundary — everything downstream reads `req.ownerId` and
nothing else. `app.set('trust proxy', <hops>)` and the edge's
`X-Forwarded-For: $remote_addr` are two halves of one control: with either
missing, a caller forges its own IP and the rate limits evaporate.

### Analytics pipeline

The origin is structurally blind to its own cache hits, so logs come from two
deliberately non-overlapping sources.

```
   edge HIT ─────────────────►  Nginx access.log  ──┐
   (never reaches Express)      (shared volume)     │  poll every 5s
                                                    ▼
   edge MISS ──► Express ──► res.on('finish') ──► RequestLog ──► /api/stats
                             ORIGIN_HIT | MISS      (30d TTL)     $facet
                                                                    │
                                                                    ▼
                                                            Dashboard (recharts)
                                                            scoped to ownerId
```

The ingester parses only `cache=HIT` lines — everything else already reached
Express and was logged there — and re-derives the transform hash from the query
string with the same parser the delivery path uses, so edge rows join cleanly
against variant rows.

### Invalidation

Open-source Nginx has no purge directive, so the origin deletes cache files
itself, matching on the plaintext `KEY:` line inside each one.

```
  POST /api/assets/:id/purge
        │
        ├─ purgeVariantsForAsset()   R2 objects, then Mongo rows
        │
        └─ purgeAssetFromEdge()      walk EDGE_CACHE_DIR
                                     read first 2KB of each file
                                     KEY: httpGET…/img/<assetId>?w=200&…
                                     unlink every match
                                     → { supported, purged, scanned }
```

Scanning rather than computing the filename is deliberate: the cache key holds
the *raw* query string, so one variant occupies several entries and enumerating
the permutations is impossible. Matching on the asset id catches all of them.

### Deployment topology

**Local — `docker compose up`.** Three containers, two shared volumes. The
origin runs as uid 101 (the Nginx worker's uid) so it can unlink cache files
Nginx created `0600`.

```
   :8090 ──► edge (nginx:1.27-alpine) ──► api (node:20) ──► mongo:8
                     │                      │                 │
                     ├── edge-cache ────────┤        mongo-data (volume)
                     └── edge-logs ─────────┘
                         (ro on the api side)

   :8787 ──► api, bound to 127.0.0.1 only — anything that reaches the
             origin directly can forge X-Forwarded-For
```

**Production — Vercel + Render.** A Render disk attaches to a single service,
so Nginx and Express share one container rather than one volume. This is the
live topology behind the deployed demo:
[snap-cdn-kohl.vercel.app](https://snap-cdn-kohl.vercel.app/) →
[snapcdn.onrender.com](https://snapcdn.onrender.com).

```
   Browser ──► Vercel   static React build
           └─► Render   one container: nginx ──► node ──► sharp
                                                  │
                                                  ├──► MongoDB Atlas
                                                  └──► Cloudflare R2
```

One container also removes the uid juggling — same user, so purging works with
no extra configuration. See
[DEPLOY_VERCEL_RENDER.md](DEPLOY_VERCEL_RENDER.md).

### Code layering

```
  routes/        mount paths, attach middleware, nothing else
     ▼
  middleware/    owner (trust boundary) · rateLimit · upload · errorHandler
     ▼
  controllers/   parse HTTP in, shape HTTP out, set headers
     ▼
  services/      all the logic — callable with no request object
     ▼
  models/        persistence and indexes only
```

Services never touch `req` or `res`, which is what makes `assetService.create`
usable from `scripts/seed-demo-data.mjs` and from a future ingest worker without
faking a request. Controllers hold no logic beyond translating between HTTP and
a service call.

---

## Stack

| Layer     | Choice                                       |
| --------- | -------------------------------------------- |
| Edge      | Nginx `proxy_cache`                          |
| API       | Node.js 20.19+ · Express 5 (ESM)              |
| Database  | MongoDB · Mongoose 9                         |
| Storage   | Cloudflare R2 via `@aws-sdk/client-s3`       |
| Transform | sharp (libvips)                              |
| Auth      | Clerk (`@clerk/express` · `@clerk/clerk-react`) |
| Client    | React 19 · Vite 8 · recharts                 |

---

## Layout

```
.
├── GETTING_STARTED.md    step-by-step setup and usage
├── DEPLOY_VERCEL_RENDER.md  deploying to Vercel + Render
├── .env.example          Shared env for both apps — copy to .env
├── .gitattributes        pins LF endings — the .sh and nginx.conf run on Linux
├── docker-compose.yml    mongo + origin + edge, one command (local)
├── vercel.json           client build + SPA routing
├── edge/nginx.conf       the edge cache
├── render/               single-container build for Render
│   ├── Dockerfile            Nginx + Node in one image
│   ├── nginx.conf.template   same cache config, binds Render's $PORT
│   └── start.sh              starts both processes
├── scripts/
│   ├── verify-edge-cache.sh   edge-vs-origin proof
│   └── seed-demo-data.mjs     generates real traffic for the dashboard
├── server/
│   ├── Dockerfile
│   ├── .dockerignore
│   └── src/
│       ├── index.js              entry point, connect + listen + shutdown
│       ├── app.js                express wiring
│       ├── config/               env validation, mongo connection
│       ├── models/
│       │   ├── Asset.js          originals
│       │   ├── Variant.js        derived renditions
│       │   └── RequestLog.js     one row per delivered image (TTL indexed)
│       ├── controllers/          HTTP in, HTTP out
│       ├── services/
│       │   ├── assetService.js       upload, dedupe, quota, purge, delete
│       │   ├── imageService.js       magic-byte + structural validation
│       │   ├── transformService.js   param parsing, hashing, sharp
│       │   ├── variantService.js     variant cache orchestration
│       │   ├── signingService.js     HMAC signing for private assets
│       │   ├── edgeCacheService.js   Nginx cache-file purging
│       │   ├── analyticsService.js   stats aggregation
│       │   ├── edgeLogIngester.js    tails Nginx's log for edge hits
│       │   └── storageService.js     R2
│       ├── routes/
│       ├── middleware/
│       │   ├── owner.js            Clerk session -> req.ownerId (trust boundary)
│       │   ├── rateLimit.js        per-IP caps on uploads and /img
│       │   ├── upload.js           multer, in memory, size-capped
│       │   └── errorHandler.js
│       └── utils/                hash, errors, validation, logger, singleflight
└── client/
    ├── vite.config.js        dev proxy + the NODE_ENV build guard
    └── src/
        ├── main.jsx              ClerkProvider + missing-key fallback
        ├── App.jsx               hash routing, sign-in gate, upload state machine
        ├── pages/Dashboard.jsx   analytics (lazy-loaded with recharts)
        ├── api/                  assets.js, stats.js, auth.js (token bridge)
        ├── utils/                format.js, metrics.js
        └── components/           Dropzone, UploadResult, TransformPlayground,
                                  StatTile, StorageSplit, ChunkErrorBoundary
```

---

## Setup

### 1. Prerequisites

- Node.js 20.19 or newer
- A MongoDB database — local (`mongodb://127.0.0.1:27017/cdn`) or Atlas
- A Cloudflare account with R2 enabled
- A [Clerk](https://clerk.com) application (free tier is fine) — the API will
  not start without its keys
- Docker, optionally — only for the full stack in step 5, which brings its own
  MongoDB and the Nginx edge. Steps 1–4 need neither.

### 2. Create the R2 bucket

1. Cloudflare dashboard → **R2** → **Create bucket** (e.g. `cdn-assets`).
2. **R2** → **Manage API Tokens** → **Create API token**, permission
   **Object Read & Write**, scoped to that bucket. Copy the access key id and
   secret — the secret is shown once.
3. Your account id is in the S3 API endpoint on the R2 overview page:
   `https://<ACCOUNT_ID>.r2.cloudflarestorage.com`.

The bucket stays private. Delivery goes through this API, not a public bucket URL.

### 3. Configure

```bash
cp .env.example .env
```

Fill in `MONGO_URI` and the four `R2_*` values.

| Variable               | Required | Default                 | Purpose                                              |
| ---------------------- | -------- | ----------------------- | ----------------------------------------------------- |
| `MONGO_URI`            | yes      | —                       | MongoDB connection string                            |
| `R2_ACCOUNT_ID`        | yes      | —                       | Cloudflare account id                                |
| `R2_ACCESS_KEY_ID`     | yes      | —                       | R2 API token key id                                  |
| `R2_SECRET_ACCESS_KEY` | yes      | —                       | R2 API token secret                                  |
| `R2_BUCKET`            | yes      | —                       | Bucket name                                          |
| `R2_ENDPOINT`          | no       | derived from account id | Override the S3 endpoint                             |
| `PORT`                 | no       | `8787`                  | API port                                             |
| `PUBLIC_BASE_URL`      | no       | `http://localhost:PORT` | Origin used to build returned asset URLs             |
| `CORS_ORIGIN`          | no       | `http://localhost:5173` | Comma-separated allowed origins, or `*`              |
| `MAX_UPLOAD_BYTES`     | no       | `10485760` (10MB)       | Upload size cap                                      |
| `ALLOWED_MIME_TYPES`   | no       | jpeg,png,webp,gif,avif  | Allowlist checked against sniffed type               |
| `CLERK_SECRET_KEY`     | **yes**  | —                       | Clerk backend key (`sk_…`)                           |
| `VITE_CLERK_PUBLISHABLE_KEY` | **yes** | —                  | Clerk frontend key (`pk_…`); the server needs it too |
| `VITE_API_BASE_URL`    | no       | empty                   | Leave empty in dev; the Vite proxy handles it        |
| `URL_SIGNING_SECRET`   | **yes**  | —                       | HMAC key for signed private-asset URLs               |
| `SIGNED_URL_TTL_SECONDS`     | no | `300`                   | Default signed-URL lifetime                          |
| `SIGNED_URL_MAX_TTL_SECONDS` | no | `604800` (7d)           | Ceiling a caller may request                         |
| `OWNER_QUOTA_BYTES`    | no       | `524288000` (500MB)     | Storage per owner, active originals only             |
| `RATE_LIMIT_UPLOADS_PER_HOUR`    | no | `20`                | Per-IP upload cap                                    |
| `RATE_LIMIT_TRANSFORMS_PER_HOUR` | no | `200`               | Per-IP `/img` cap, counted only on cache misses      |
| `TRUST_PROXY_HOPS`     | no       | `1`                     | Proxy hops in front of the origin; `0` if unproxied  |
| `EDGE_CACHE_DIR`       | no       | empty                   | Nginx cache path, for purging; compose sets it       |
| `EDGE_ACCESS_LOG`      | no       | empty                   | Nginx access log, tailed for edge hits; compose sets it |
| `EDGE_ACCESS_LOG_POLL_MS` | no    | `5000`                  | How often that log is polled                         |
| `ANALYTICS_RETENTION_SECONDS` | no | `2592000` (30d)        | TTL on request-log rows                              |

`URL_SIGNING_SECRET` has no default on purpose — a generated one would
invalidate every issued link on restart and differ between instances. Generate:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Three more are read only by tooling, not by the server:

| Variable              | Read by        | Default                 | Purpose                                     |
| --------------------- | -------------- | ------------------------ | -------------------------------------------- |
| `EDGE_PORT`           | docker-compose | `8090`                  | Host port for the Nginx edge                |
| `ORIGIN_PORT`         | docker-compose | `8787`                  | Host port the origin is published on        |
| `VITE_DEV_API_TARGET` | vite.config.js | `http://localhost:8787` | Where the dev proxy sends `/api` and `/img` |

The server reads the root `.env`; a `server/.env` overrides individual keys.
Vite reads the same root file but only inlines `VITE_`-prefixed variables, so
the R2 secrets never enter the client bundle.

> `PORT` defaults to **8787**, not 8080 — Apache/XAMPP commonly squats on 8080,
> and the collision surfaces as confusing 404s through the dev proxy.

> **Never put `NODE_ENV` in the root `.env`.** Vite reads that file, and a
> `NODE_ENV=development` line makes `vite build` emit React's *development*
> build — roughly double the bundle, dev-only warning paths, slower rendering,
> and no warning in the build output. `client/vite.config.js` fails the build if
> it finds one. Set `NODE_ENV` from the process, or in `server/.env`, which Vite
> never reads.

### 4. Run

Two terminals:

```bash
npm --prefix server run dev
```

```bash
npm --prefix client run dev
```

API on <http://localhost:8787>, UI on <http://localhost:5173>. The Vite dev
server proxies `/api` and `/img` to the API, so there are no CORS concerns in
development.

Install first if you haven't:

```bash
npm --prefix server install && npm --prefix client install
```

This runs the origin bare, with no edge cache in front of it.

### 5. Or run the whole stack in Docker

MongoDB, the origin, and the Nginx edge together:

```bash
docker compose up --build
```

Compose reads the same repo-root `.env` for the R2 credentials.

| Service | URL                     | Role                                            |
| ------- | ------------------------ | ------------------------------------------------ |
| `edge`  | <http://localhost:8090> | Nginx cache — **the entry point**               |
| `api`   | <http://localhost:8787> | Express origin, published so you can compare    |
| `mongo` | internal                | not published; uncomment the port to attach     |

Both ports are published deliberately: hitting the same path on `:8090` and
`:8787` and diffing the headers is the whole demonstration.

In this stack `PUBLIC_BASE_URL` is overridden to the edge, so uploaded asset
URLs point at `:8090` and are cacheable by default. Point the Vite dev server at
the edge too by setting this in `.env`:

```
VITE_DEV_API_TARGET=http://localhost:8090
```

`vite.config.js` reads it from that file as well as from the shell, so it works
in PowerShell and bash alike; the dev server prints the target it resolved on
startup. A shell variable still takes precedence when one is set.

Shut down with `docker compose down`, or `docker compose down -v` to also wipe
the Mongo data and the edge cache volume.

---

## API

Every `/api/*` endpoint requires a Clerk session — send
`Authorization: Bearer <token>`, or `401`. `/img/:id` is the exception and stays
open for public assets. See [Auth](#auth) below.

The examples below use `:8787`, the origin. Running the Docker stack the entry
point is the edge on `:8090` — same paths, same responses, plus the caching
headers described in [How the caching flow works](#how-the-caching-flow-works).
Against the live deployment, substitute
`https://snapcdn.onrender.com` for the host.

### `POST /api/assets`

`multipart/form-data` with one file in the `file` field. Optional `isPrivate`
field (`"true"`/`"false"`).

```bash
curl -F "file=@photo.jpg" -H "Authorization: Bearer <token>" http://localhost:8787/api/assets
```

`201 Created` — or `200 OK` with `"deduped": true` when the same owner already
holds a file with identical bytes, in which case nothing new is written to R2.
Always read `isPrivate` off the response: a dedupe hit can return an asset that
is *more* private than the upload asked for (see
[Design notes](#design-notes)), never less.

```json
{
  "assetId": "0d9c9b7e-8d1c-4a1c-9f6a-4a0f2b7e1c33",
  "url": "http://localhost:8787/img/0d9c9b7e-8d1c-4a1c-9f6a-4a0f2b7e1c33",
  "mimeType": "image/jpeg",
  "sizeBytes": 184203,
  "width": 1600,
  "height": 900,
  "isPrivate": false,
  "status": "active",
  "createdAt": "2026-07-27T11:22:03.114Z",
  "deduped": false
}
```

| Status | Cause                                                                        |
| ------ | ------------------------------------------------------------------------------ |
| `400`  | No file, wrong field name, or empty file                                      |
| `413`  | Over `MAX_UPLOAD_BYTES`, implausible pixel dimensions, or over the owner quota |
| `415`  | Type not in the allowlist, or bytes don't parse as an image                   |
| `429`  | Over the per-IP upload limit                                                  |
| `502`  | R2 rejected the write                                                         |

The two `413`s differ by `error.code`: `payload_too_large` for a single oversized
file, `quota_exceeded` when the owner is out of storage. The quota check runs
*after* the dedupe check, so re-uploading bytes you already hold is never
refused for being over quota.

### `GET /img/:id`

With no query params, streams the original bytes with the stored `Content-Type`.
Supports `HEAD` and conditional requests via `ETag` (the content hash).

```bash
curl -I http://localhost:8787/img/<assetId>
```

Public responses are `Cache-Control: public, max-age=31536000, immutable` — safe
because the bytes at a given URL never change.

**Private assets** (`isPrivate=true` at upload) need either the owner's
Clerk session or a valid signed URL. The failure status is split on
purpose: **no signature at all returns `404`**, identical to an id that does not
exist, while a signature that is present but wrong or expired returns `403`.
A flat `403` would make the endpoint an existence oracle — `403` meaning "real
and private", `404` meaning "no such id" — so private ids could be enumerated.
A caller who presents a signature has already shown they know the id, so telling
them why it failed leaks nothing and keeps expiry debuggable. They are
served `Cache-Control: private, no-store`, which is what keeps them off the
shared edge — verified: repeat requests for the same signed URL always report
`X-Edge-Cache: MISS` and nothing for that asset is ever written to the edge's
disk. The edge needs no concept of ownership for this to hold.

### `GET /img/:id?w=&h=&format=&q=` — transforms

| Param    | Range                        | Notes                                       |
| -------- | ------------------------------ | ---------------------------------------------- |
| `w`      | 1–4000                       | Optional; omit for auto                       |
| `h`      | 1–4000                       | Optional; omit for auto                       |
| `format` | `jpeg` `png` `webp` `avif`   | Omit to keep the source format                |
| `q`      | 1–100                        | Only valid alongside `format`                 |

```bash
curl -D- -o out.webp "http://localhost:8787/img/<assetId>?w=800&format=webp&q=75"
```

```
HTTP/1.1 200 OK
Content-Type: image/webp
ETag: "b3f1c02d9a774e18"
Cache-Control: public, max-age=31536000, immutable
X-Cache: MISS
```

`X-Cache: MISS` means the rendition was produced for this request and stored;
`HIT` means it was served from an existing variant. Resizing uses `fit: inside`
— aspect ratio is preserved, nothing is cropped, and images are never upscaled
past their original dimensions, so `?w=4000` on a 500px-wide image returns 500px.

Anything malformed is a `400` rather than a silent fallback to the original, so
a typo'd `?w=800px` does not quietly bill you for the full-size image.
Unrecognised params (`?utm_source=…`) are ignored and do not fragment the cache.

| Status | Cause                                                              |
| ------ | ---------------------------------------------------------------------- |
| `400`  | Param out of range, non-integer, repeated, or `q` without `format` |
| `403`  | Private asset with an altered or expired signature                   |
| `404`  | Unknown or deleted asset, **or a private asset with no signature**   |
| `422`  | The stored original could not be decoded by sharp                   |
| `429`  | Over the per-IP transform limit                                     |

### `POST /api/assets/:id/purge`

Drops every derived copy — variants in R2 and Mongo, plus every cached response
at the edge — while leaving the asset itself active. Useful after changing
transform settings.

```bash
curl -X POST -H "Authorization: Bearer <token>" http://localhost:8090/api/assets/<assetId>/purge
```

```json
{
  "assetId": "…",
  "status": "active",
  "purged": { "variants": 2, "edgeEntries": 2, "edgeSupported": true }
}
```

`edgeSupported: false` means `EDGE_CACHE_DIR` is unset or unreachable, so only
R2 and Mongo were purged. See
[How edge purging works](#how-edge-purging-works).

### `DELETE /api/assets/:id`

Soft-deletes the record (`status: "deleted"`), removes the original from R2, and
runs the same full purge as above.

```bash
curl -X DELETE -H "Authorization: Bearer $CLERK_TOKEN" http://localhost:8090/api/assets/<assetId>
```

The record flips first so delivery stops immediately; if the R2 delete then
fails the object is orphaned and logged, which is recoverable. The reverse order
would leave a live record pointing at a missing file. Neither purge step can
abort the delete — a half-finished delete because the edge was unreachable is
worse than one that logs and moves on.

### `POST /api/assets/:id/sign`

Issues a signed URL for a private asset. The signature is HMAC-SHA256 over the
asset id, the canonical transform params, and the expiry.

```bash
curl -X POST -H "Authorization: Bearer <token>" -H "Content-Type: application/json" \
  -d '{"w":300,"format":"webp","expiresIn":120}' \
  http://localhost:8090/api/assets/<assetId>/sign
```

```json
{
  "assetId": "…",
  "url": "http://localhost:8090/img/…?w=300&format=webp&exp=1785169881&sig=350946…",
  "expiresAt": "2026-07-27T16:31:21.000Z",
  "expiresIn": 120,
  "isPrivate": true,
  "params": "format=webp&w=300"
}
```

The params are inside the signed payload, so a link for `?w=300` cannot be
edited to `?w=1200` — that returns `403`. Because the payload uses the
*canonical* param string, reordering params keeps a link valid, and appending
something the origin ignores (`?utm_source=`) does too.

Signing a **public** asset returns `400`. Delivery only checks signatures on
private assets, so the link would work signed or not — it looks like protection
without being any. It also fragments the edge cache, since `sig` is part of the
cache key and every issued link would mint another entry for identical bytes.

### `GET /api/assets/usage`

Bytes held against the owner's quota.

```json
{ "usedBytes": 595030, "assetCount": 2, "quotaBytes": 524288000, "remainingBytes": 523692970 }
```

### `GET /api/stats?window=1h|24h|7d|30d`

Everything the dashboard renders, in one response: summary counters, the
hit/miss latency split, the storage breakdown, the top 10 assets, and a
bucketed time series. Defaults to `24h`.

**Scoped to the signed-in user.** Request logs carry an assetId but no owner —
edge-hit rows come from Nginx's access log, which knows nothing about
ownership — so scoping resolves the caller's assets first and filters on those.
Without it, any signed-in user would see every other user's traffic, storage
and asset ids. Assets of every status are included, so deleting one does not
retroactively rewrite last week's numbers.

```json
{
  "window": { "key": "24h", "label": "Last 24 hours", "since": "…" },
  "summary": {
    "totalRequests": 2074, "cacheHits": 1806, "misses": 268,
    "hitRatio": 0.871, "edgeHits": 1668, "originHits": 138,
    "bytesServed": 114140837, "bytesSaved": 96700000, "transformsRun": 268
  },
  "latency":  { "edgeHitMs": 0.8, "originHitMs": 85.5, "missMs": 685, "hitMs": 7.2 },
  "storage":  { "originalBytes": …, "variantBytes": …, "totalBytes": … },
  "topAssets": [ { "assetId": "…", "requests": 64, "hitRatio": 0.94, … } ],
  "series":    [ { "t": "…", "requests": 96, "hits": 84, "hitRatio": 0.875, … } ]
}
```

One `$facet` aggregation covers the log-derived figures; the storage totals run
in parallel against the other two collections.

### `GET /health`

Liveness plus Mongo connection state.

---

## How the caching flow works

The [three caches](#the-three-caches) are laid out above; this is what happens
request by request, and why each layer is configured the way it is.

### Request by request

**First request for a URL — `X-Edge-Cache: MISS`, `X-Cache: MISS`.**
Nginx has never seen the URL, so it forwards to Express. Express normalizes the
query params, hashes them, and finds no `Variant` row. It fetches the original
from R2, runs sharp, writes the rendition back to R2, inserts the `Variant`, and
responds with `Cache-Control: public, max-age=31536000, immutable` and
`ETag: "<transformHash>"`. Nginx stores that response — headers included — and
passes it on.

**Second request, same URL — `X-Edge-Cache: HIT`.**
Nginx answers from its own disk. Express is never contacted; the access log
shows `upstream=-`. This is the case that matters: the origin, Mongo, R2, and
sharp are all completely idle.

**The confusing part, and a good interview answer.** On an edge HIT you will see
`X-Edge-Cache: HIT` *and* `X-Cache: MISS` together. That is not a contradiction
— `X-Cache` is a stored header, frozen at the moment the origin first produced
the rendition. It describes history, not this request. `X-Edge-Cache` is the
only header describing what just happened.

**A different transform — `?w=400` instead of `?w=800`.**
Different URL, so a different edge key, so a MISS at the edge. Express hashes
the params to a different `transformHash`, so a variant miss too, and sharp runs
again.

**The same transform after an edge eviction.**
Edge MISS, but Express finds the `Variant` row and streams the stored rendition
straight from R2 — `X-Cache: HIT`. sharp does not run. This is why the origin
keeps its own cache instead of relying on the edge: eviction at the edge costs a
byte range from R2, not a re-encode.

### Why each layer is configured the way it is

**The edge key is the full URL** — `$scheme$request_method$host$uri$is_args$args`
— so `?w=300` and `?w=600` can never collide.

**Nginx does not decide TTLs.** There is no `proxy_cache_valid` at all and no
`proxy_ignore_headers`, so lifetime comes entirely from the origin's
`Cache-Control`. That single decision carries a security property for free:
private assets are sent `private, no-store`, so **Nginx never writes them to
disk**, without the edge needing any concept of ownership.

Errors are never cached, for the same reason. There was a
`proxy_cache_valid 404 10s` here; combined with private assets returning `404`
to unauthenticated callers, it meant one anonymous probe cached that `404` and
the owner's own authenticated request was then served the cached miss. The edge
cache key does not include the caller, so authorization outcomes must not be
cacheable — the origin now sends `Cache-Control: no-store` on every error.

**`proxy_cache_lock on`** is the edge-level twin of the origin's single-flight
map. Ten concurrent requests for one cold URL send exactly one request upstream;
the rest wait. Without it a newly popular image triggers ten identical sharp
runs.

**`proxy_cache_revalidate on`** makes Nginx send `If-None-Match` with the stored
ETag when an entry expires, so an unchanged rendition costs a 304 rather than a
full re-transfer.

**`proxy_cache_use_stale` + `proxy_cache_background_update`** serve a stale
rendition during an origin blip and refresh it out of band, so a slow origin
never becomes a slow edge.

**`client_max_body_size 12m`** matters more than it looks. Nginx defaults to
**1m**, which would reject every upload with an HTML 413 before Express saw it.
The 12m ceiling sits above the origin's own 10MB rule on purpose, so an
oversized upload gets the origin's JSON error rather than the edge's HTML one.

---

## How edge purging works

Open-source Nginx has no purge directive: `proxy_cache_purge` is a commercial
feature and `ngx_cache_purge` is not in the official image. So the origin
deletes the cache files itself.

Each cache file starts with a binary header followed by a **plaintext
`KEY: <cache key>` line** — the exact key Nginx built from
`$scheme$request_method$host$uri$is_args$args`:

```
KEY: httpGETlocalhost/img/96b1b7c4-b749-44a8-9d66-e70369585f0b?w=200&format=webp
```

`edgeCacheService.js` walks the cache directory, reads the first 2KB of each
file, and unlinks any whose key contains `/img/<assetId>`.

**Why scan instead of computing the filename?** Nginx names files after the MD5
of the cache key, so a single URL could be located directly. But the key holds
the *raw* query string, so one variant can occupy several entries:
`?w=300&format=webp` and `?format=webp&w=300` hash differently, and any
`?utm_source=…` adds more. Enumerating every permutation is impossible.
Matching on the asset id catches all of them plus the untransformed original.

Three practical details this depends on:

- **The API container runs as uid 101**, the Nginx worker's uid. Nginx writes
  cache files `0600` and directories `0700` under its own user, so nothing else
  can read or unlink them — and purging needs both. Nginx cannot move to the
  API's uid instead, because its master process needs root to bind `:80`.
- **Both containers mount the same `edge-cache` volume.**
- **Deleting a file Nginx is mid-way through serving is safe.** The open
  descriptor stays valid, and the entry becomes a miss on the next request —
  confirmed: after a purge the next request is `MISS`, the one after is `HIT`,
  and the error log stays clean.

Without `EDGE_CACHE_DIR` set the purge degrades to R2 and Mongo only, and the
response reports `edgeSupported: false` rather than failing.

---

## Analytics: the blind-spot problem

The dashboard's headline metric is the cache hit ratio. Measuring it has one
genuinely awkward property, and it is the most interesting thing in this stage:

> **The origin cannot see its own cache hits.** An edge hit is answered by Nginx
> from disk and never reaches Express. The most common request is precisely the
> one the application is blindest to — so an application-only log would report a
> hit ratio near zero and call it accurate.

So request logs come from two sources that are deliberately non-overlapping:

| Source | Rows it writes | How |
| --- | --- | --- |
| Express (`imageController`) | `ORIGIN_HIT`, `MISS` | on `res.finish`, fire-and-forget |
| `edgeLogIngester` | `EDGE_HIT` only | tails Nginx's access log |

Nginx writes its access log twice: once to stdout (so `docker compose logs edge`
still works) and once to a file on a volume shared with the origin. The ingester
polls that file, parses only `cache=HIT` lines — everything else already reached
Express and was logged there — and re-derives the transform hash from the query
string using the same parser the delivery path uses, so edge rows join cleanly
against variant rows.

Details worth knowing: it starts from the end of the existing file so a restart
does not double-count history, resets its offset if the file is rotated or
truncated, and only advances past whole lines so a partial trailing write is
re-read next tick.

`cacheResult` is defined by *cost*, not by layer:

- `EDGE_HIT` — Nginx served it. No origin, no Mongo, no R2, no sharp.
- `ORIGIN_HIT` — Express served stored bytes: an existing variant, or an
  untransformed original. One R2 read.
- `MISS` — sharp actually ran.

Which makes the latency chart the clearest picture of what the whole system is
for. Measured on real traffic:

```
Edge hit     0.8 ms
Origin hit    86 ms
Miss         685 ms
```

"Bandwidth saved" is bytes delivered without a transform running. Note this is
the *compute* saved, not transfer — those bytes still crossed the wire.

Rows carry a 30-day TTL index rather than living in a capped collection:
retention that means something ("the last 30 days") beats a fixed byte ceiling,
and it leaves the collection ordinary — capped collections cannot be sharded and
resist deletes.

### Filling the dashboard

```bash
node scripts/seed-demo-data.mjs
```

Uploads a handful of generated images and drives real traffic against them —
real transforms, real edge hits, real latencies, all through the public API.

A full run issues about 145 image requests and 5 uploads, against per-IP caps of
200 and 20 per hour. A second run inside the same hour will be rate limited; the
script stops with the reset time rather than quietly recording requests that
were never served. To seed repeatedly, raise the caps first:

```bash
RATE_LIMIT_TRANSFORMS_PER_HOUR=2000 RATE_LIMIT_UPLOADS_PER_HOUR=200 docker compose up -d api
```

Live traffic all lands within a couple of minutes, though, which collapses into
a single time bucket and leaves the line chart with one point. `--backfill` adds
48h of **synthetic history** so the time series has a shape:

```bash
node scripts/seed-demo-data.mjs --backfill
```

Those rows are generated, not observed, and are tagged `synthetic: true` — say
so if anyone asks what they are looking at. Drop them with:

```bash
docker compose exec -T mongo mongosh cdn --quiet --eval 'db.requestlogs.deleteMany({ synthetic: true })'
```

---

## Abuse prevention

**Per-IP rate limits** on the two endpoints that cost money: uploads (R2 writes,
storage) and `/img` (CPU, then more storage). Responses carry `RateLimit` and
`RateLimit-Policy` headers and a `429` uses the normal error envelope.

Transform limits only count requests that *reach* the origin — anything the edge
serves from cache never gets there. The limit tracks work performed, not images
delivered, which is the right shape.

**`trust proxy` is an exact hop count, never `true`.** This one matters, and it
is easy to get wrong in a way that silently disables the whole limit. With
`true`, Express takes the *leftmost* `X-Forwarded-For` entry — which the client
writes — so a caller can rotate that header and mint an unlimited number of
rate-limit buckets. The edge complements this by setting
`X-Forwarded-For: $remote_addr` rather than `$proxy_add_x_forwarded_for`: it is
the outermost proxy, so whatever the client sent is unverifiable and is
discarded rather than prepended.

> Both halves are needed. During testing, spoofing `X-Forwarded-For` straight at
> the origin returned `201` while the real IP was sitting on `429` — a complete
> bypass. That is why `docker-compose.yml` binds the origin to `127.0.0.1`
> instead of `0.0.0.0`: anything that can reach the origin directly can forge a
> client IP. **Do not publish the origin port in a real deployment.**

**Storage quota per owner**, counted over active originals. Variants are
excluded deliberately: they are derived, the owner does not choose their size,
and counting them would let a stranger's transform requests eat someone else's
quota. Two concurrent uploads can both pass the check and land slightly over —
the overshoot is bounded by one file, which is a better trade than a transaction
around every upload.

Limits are held in process memory, so they are per instance: two API replicas
give roughly double the effective allowance. A shared store
(`rate-limit-redis`) is a one-line swap in `middleware/rateLimit.js`.

---

## Verifying the cache

With the Docker stack running:

```bash
bash scripts/verify-edge-cache.sh -f photo.jpg
```

It uploads, requests one transform URL three times (with a random width, so the
key is guaranteed cold even on a re-run), prints the headers, and then shows the
edge access log. Pass an existing `<assetId>` instead of `-f` to skip the
upload, and set `EDGE=` to point it somewhere other than `http://localhost:8090`.
On Windows run it from Git Bash, as above.

Or by hand:

```bash
curl -s -o /dev/null -D - "http://localhost:8090/img/<assetId>?w=400&format=webp"
```

Three independent signals:

| Signal                                      | Meaning                                  |
| ---------------------------------------------- | -------------------------------------------- |
| `X-Edge-Cache: MISS` → `HIT`                | Nginx served the second request          |
| `X-Cache`                                   | origin variant cache, frozen when stored |
| access log `upstream=-`                     | the request never reached Express        |

The access log is the one that actually proves it, because Nginx reports it
rather than the application:

```bash
docker compose logs edge
```

```
GET "/img/70db2a27…?w=400" status=200 cache=MISS upstream=172.18.0.3:8787 rt=0.011
GET "/img/70db2a27…?w=400" status=200 cache=HIT  upstream=-               rt=0.000
```

`upstream=-` means no origin connection was made at all. The transform
playground shows the same two layers side by side as **Edge** and **Origin**.

---

## Design notes

**Type validation happens in two passes.** `Content-Type` and the filename
extension are both attacker-controlled and are never trusted. First the type is
sniffed from magic bytes (`file-type`); then the header is actually parsed for
dimensions (`image-size`). The second pass matters because the first is a short
prefix match — GIF is three bytes — so a text or HTML file prefixed with `GIF`
passes it. Delivery also sets `X-Content-Type-Options: nosniff`, which is what
actually prevents a browser reinterpreting a crafted `image/gif` response as
HTML. Requesting any transform re-encodes through sharp, which drops any
non-image payload entirely — but the untransformed original is still served
byte-for-byte, so `nosniff` remains the guarantee that matters there.

**SVG is excluded by design.** It has no magic number and is an active document
format (scripts, external references), not a bitmap.

**Dedupe is per owner.** A unique partial index on `{ownerId, contentHash}`
filtered to `status: "active"` both serves the lookup and settles the race when
two identical uploads land at once — the loser's object is deleted and the
winner's record returned. Soft-deleted rows are outside the index, so
re-uploading something you deleted works.

**Dedupe tightens visibility, never loosens it.** Matching on bytes alone meant
uploading a file with `isPrivate=true` could return an existing *public* asset —
the caller asked for privacy and got a publicly fetchable URL with nothing
saying so. Now a private upload that dedupes onto a public asset flips it to
private and purges its variants and every cached edge copy, because anything
cached while it was public carries `public, max-age=31536000` and would keep
being served. The reverse never happens: a public upload onto an existing
private asset leaves it private. Escalating does revoke anonymous access to a
URL that already worked, which is exactly what the owner just asked for.

**Bodies are never buffered on delivery.** `/img/:id` pipes the R2 stream
straight to the response, so memory per request is flat regardless of file size.
Uploads *are* buffered in memory, which the 10MB cap keeps bounded — and the
whole buffer is needed anyway to hash and sniff before deciding to store it.
Transforms necessarily buffer too: sharp needs the whole input.

**Pixel dimensions are bounded** (20,000px per side, 50MP total) to reject
decompression bombs before sharp runs resizes over these buffers.

**The transform hash is a cache key, not a digest of the output.** Params are
normalized (empty values dropped, format lowercased, keys sorted) into a
canonical string, and its sha256 truncated to 16 hex characters. So
`?w=300&format=webp` and `?format=WebP&w=300` are one cache entry, and the hash
doubles as the `ETag` — valid because originals are immutable, which makes
`assetId` + params deterministic. Note that `?format=webp` and
`?format=webp&q=80` are *separate* entries even if sharp's default quality makes
them byte-identical; synthesizing defaults into the key was rejected as more
surprising than the duplication it saves.

**Stampede protection is a single-flight map.** `utils/singleflight.js` collapses
concurrent requests for the same uncached variant onto one in-flight promise.
Without it, N simultaneous requests for a newly popular image each fetch the
original and each run sharp. The work is registered synchronously — no `await`
between the lookup and the insert — otherwise two callers could both miss and
both start. Scope is one process: behind multiple instances the worst case
degrades to one transform per instance rather than one per request. Making it
global needs a shared lock (Redis `SET NX PX` plus a short retry loop), and the
interface is shaped so that swap stays contained.

**Variants are hard-deleted, assets are soft-deleted.** A variant is fully
regenerable from its original plus its params, so there is nothing to preserve.
Deleting an asset purges its variants from R2 and Mongo first.

---

## Auth

**Clerk**, verified server-side. `req.ownerId` is the Clerk `userId` from a
checked session token — nothing else in the application reads identity, so
`server/src/middleware/owner.js` is the whole of the trust boundary.

It replaced an `x-owner-id` request header, which the caller wrote. That header
meant anyone could read a private asset, mint a signed URL for one, delete
another user's library, or sidestep the per-owner storage quota by inventing a
new owner id per upload. There is deliberately **no fallback owner**: a default
would quietly make every anonymous request valid again, which is the exact hole
being closed.

| Surface | Access |
| --- | --- |
| `POST/DELETE /api/assets/*`, `GET /api/stats` | signed in, else `401` |
| `GET /img/:id` — public asset | open to anyone |
| `GET /img/:id` — private asset | the owner's session, or a signed URL |

`/img` stays open on purpose: it is the CDN surface, and a plain `<img src>`
cannot send an `Authorization` header. That is also why signed URLs are now
load-bearing rather than decorative — they are the only way to share a private
image with something that cannot authenticate.

Session failures fail closed. A malformed `Authorization: Bearer <junk>` makes
Clerk's `decodeJwt` throw before it checks any signature; unhandled that escapes
as a `500`, so verification errors are caught and downgraded to "no session",
which becomes a clean `401`. `/health` is mounted *before* the Clerk middleware
— a liveness probe must report whether the process is up, not whether auth is
configured. With it behind, a bad key made `/health` return `500`, marked the
container unhealthy, and stopped the edge from starting at all.

---

## What I would do next

An **automated test suite** is the honest first answer: everything here was
verified, but by hand, and the harnesses were thrown away each time. The bug
that best argues for it was found by accident — a throwaway script happened to
upload the same bytes twice and exposed that dedupe ignored the `isPrivate`
flag, silently handing back a public asset when privacy had been asked for.

After that: a **shared store** (Redis) for rate limits, single-flight and the
log-tail offset, so those guarantees survive more than one instance; **LRU
eviction** of variants using the `hitCount`/`lastAccessedAt` already recorded on
each one; **purge fan-out** across multiple edges; and moving edge-hit ingestion
from a tailed file to **syslog**, which removes the log growth, the offset
tracking and the rotation problem in one move.

---

## Known limitations

- **Purging is single-node.** The origin unlinks files from one mounted cache
  volume. With several edges each keeping its own cache, a purge would have to
  fan out to all of them — a small internal endpoint per edge, or a shared
  volume. As shipped, one origin and one edge, so this holds.
- **Query param order fragments the edge cache.** `?w=300&format=webp` and
  `?format=webp&w=300` are one variant at the origin — the transform hash sorts
  keys — but two entries at the edge, because Nginx cannot sort args without
  Lua. Duplicate storage, not incorrect results, and purging catches every
  permutation because it matches on the asset id.
- **A purge is O(cache size).** It walks every cached file rather than seeking
  known filenames. Fine at this scale and for how rarely it runs; a very large
  cache would want an index of asset id → cache keys instead.
- **Rate limits are per process and per IP.** In-memory, so replicas multiply
  the allowance, and NAT'd users share a bucket. Now that requests carry a
  verified identity, keying on the Clerk user rather than the IP would be
  fairer for authenticated routes — `/img` has to stay IP-keyed, since it
  serves anonymous traffic. Both want a shared store first.
- **Signed URLs cannot be revoked individually.** Rotating
  `URL_SIGNING_SECRET` invalidates every outstanding link at once; there is no
  per-link deny list. Keep TTLs short.
- **Quota counts originals only**, so variant sprawl is not charged to anyone.
  The transform limit is what bounds it, indirectly.
- **Edge-hit timestamps have one-second resolution.** They come from Nginx's
  `$time_iso8601`, which is the right time but not a precise one. Fine at
  minute buckets and coarser.
- **The ingester is one reader.** Two API replicas tailing the same log would
  each ingest every line and double-count. A shared offset (or shipping the log
  properly) is the fix before scaling out. Until then, only one instance should
  have `EDGE_ACCESS_LOG` set.
- **Edge hits written while the origin is down are lost.** The ingester resumes
  from the end of the file on boot rather than replaying it, which trades a gap
  for never double-counting. The deliberate direction, but it is a gap.
- **The edge access log grows without bound.** The cache volume is capped
  (`max_size=2g`); the log volume is not, and the nginx image ships no
  logrotate. At the observed ~146 bytes per line that is roughly 1GB per 7M
  requests, so it is slow rather than harmless. Rotating it properly needs
  logrotate plus `SIGUSR1` to make nginx reopen the file — awkward across
  containers — so the better fix is to stop using a file at all: nginx can write
  `access_log syslog:server=api:5140,tag=edge edge;` and the origin can listen on
  a UDP socket, which removes the growth, the offset tracking and the rotation
  handling together. Until then, `docker compose down -v` clears it.
- **`/api/stats` scans the whole window on each call**, and resolves the
  caller's asset ids into an `$in` filter first. Fine at these volumes; a large
  library wants `ownerId` denormalised onto `RequestLog` and a pre-aggregated
  rollup.
- **Animated GIFs flatten to their first frame when transformed.** sharp needs
  `{ animated: true }` to read every frame, which multiplies memory by the frame
  count and is not bounded here. The untransformed original still serves the
  full animation.
- **The variant cache never evicts.** Every distinct set of params for an asset
  is stored forever. `hitCount` and `lastAccessedAt` are recorded for exactly
  this reason — an LRU sweep is the next step — but nothing consumes them yet.
- **A malicious client can inflate storage**, since any in-range `w`/`h` pair
  mints a new variant against a public asset — and `/img` is open by design, so
  authentication does not close this. A real deployment wants signed URLs for
  every rendition, or an allowlist of preset sizes.
- **Single-flight is per process**; see the design note above.
- **No asset browser.** There is no endpoint to list your own uploads, so the
  UI can only show the asset you just uploaded. Ownership is enforced, but
  nothing surfaces it.

---

## Later stages

- An asset browser: there is no endpoint to list your own uploads yet
- LRU eviction of stored variants, using the `hitCount` and `lastAccessedAt`
  already recorded on each one
- Shared stores for rate limits, single-flight and the log offset, plus purge
  fan-out across multiple edges
- An automated test suite
