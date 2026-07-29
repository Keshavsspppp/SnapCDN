# Deploying to Vercel + Render

Client on Vercel, everything else in one Render service. Free on both, plus
MongoDB Atlas, Cloudflare R2 and Clerk free tiers.

Local development is unchanged — `docker compose up` still works exactly as
before. Nothing in this guide alters it.

---

## What gets deployed where

```
Browser ──► Vercel  (the React client, static)
        └─► Render  (one container: Nginx edge cache ──► Express origin ──► sharp)
                                                   │
                              MongoDB Atlas ◄───────┤
                              Cloudflare R2 ◄───────┘
```

**Why one container on Render.** A Render disk attaches to a single service, so
the API and Nginx cannot be two services sharing a volume. They share one
container instead, which keeps the three features that depend on a common
filesystem: edge caching, cache purging, and edge-hit analytics. It also removes
the `user: '101:101'` line docker-compose needs — one container means one user,
so the origin can already unlink the cache files Nginx wrote.

New files, none of which affect local development:

| File | Purpose |
| --- | --- |
| `render/Dockerfile` | Nginx + Node in one image |
| `render/nginx.conf.template` | edge config, binds Render's `$PORT` |
| `render/start.sh` | starts both processes |
| `vercel.json` | client build + SPA routing |

---

## 1. MongoDB Atlas

1. Create a free **M0** cluster at <https://cloud.mongodb.com>
2. **Database Access** → add a user, copy the password
3. **Network Access** → add `0.0.0.0/0`

   Render's outbound IPs are not static on the free tier, so an allowlist is not
   practical. Access is still gated by the database password — but treat that
   password as a real secret.
4. Copy the connection string, and append the database name:
   `mongodb+srv://user:pass@cluster.mongodb.net/cdn?retryWrites=true&w=majority`

---

## 2. Clerk production instance

Development keys only work on localhost, and stamp "Development mode" across
the sign-in box.

1. Clerk dashboard → **Create production instance**
2. Add your Vercel domain (e.g. `my-cdn.vercel.app`) and complete Clerk's DNS
   records
3. Copy the `pk_live_…` / `sk_live_…` pair

> If you are only demoing and do not want to configure DNS, the `pk_test_` pair
> does work on a deployed site — it just shows the development badge. Fine for a
> first deploy, worth fixing before sharing the link.

---

## 3. Render service

**New → Web Service → connect your repo.**

| Setting | Value |
| --- | --- |
| Language | `Docker` |
| Dockerfile Path | `render/Dockerfile` |
| Docker Build Context Directory | `.` (repo root) |
| Health Check Path | `/health` |
| Instance Type | Free |

The build context must be the repo root — the Dockerfile copies from `server/`.

### Environment variables

Add these under **Environment**. Do not set `PORT`; Render injects it, and
`start.sh` hands it to Nginx while moving the origin to a private port.

| Key | Value |
| --- | --- |
| `MONGO_URI` | the Atlas string from step 1 |
| `R2_ACCOUNT_ID` | your 32-character account id |
| `R2_ACCESS_KEY_ID` | from Cloudflare |
| `R2_SECRET_ACCESS_KEY` | from Cloudflare |
| `R2_BUCKET` | `cdn-assets` |
| `CLERK_SECRET_KEY` | `sk_live_…` |
| `VITE_CLERK_PUBLISHABLE_KEY` | `pk_live_…` |
| `URL_SIGNING_SECRET` | **a fresh one**, see below |
| `PUBLIC_BASE_URL` | `https://<your-service>.onrender.com` |
| `CORS_ORIGIN` | `https://<your-project>.vercel.app` |

Generate a signing secret — do not reuse your local one:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

`R2_ACCOUNT_ID` is **only the 32-character id**, not the full
`https://….r2.cloudflarestorage.com/bucket` URL, and must have no trailing
spaces. Both mistakes break signing with an unhelpful error.

`EDGE_CACHE_DIR`, `EDGE_ACCESS_LOG` and `TRUST_PROXY_HOPS` are already baked
into the image. Leave them alone.

Deploy. First build takes a few minutes — sharp and Nginx both install.

---

## 4. Vercel

**Add New → Project → import the same repo.** `vercel.json` supplies the build
command, output directory and SPA routing, so accept the defaults.

Under **Environment Variables**:

| Key | Value |
| --- | --- |
| `VITE_CLERK_PUBLISHABLE_KEY` | `pk_live_…` |
| `VITE_API_BASE_URL` | `https://<your-service>.onrender.com` |

`VITE_API_BASE_URL` is what points the client at Render. Leave it out and the
client calls its own Vercel origin, where there is no API, and every request
404s.

**Do not add `NODE_ENV`.** The client build fails on purpose if it finds one —
it would ship React's development build.

Deploy, then go back to Render and set `CORS_ORIGIN` to the real Vercel URL if
you guessed it earlier.

---

## 5. Verify

```bash
API=https://<your-service>.onrender.com

curl -s $API/health
# {"status":"ok","mongo":"connected",...}
```

Then the things that fail silently rather than loudly:

```bash
# Protected endpoints must reject anonymous callers
curl -s -o /dev/null -w '%{http_code}\n' $API/api/stats                 # 401

# The pre-auth spoofing attack must not work
curl -s -o /dev/null -w '%{http_code}\n' \
  -H 'x-owner-id: anyone' $API/api/assets/usage                         # 401
```

Open the Vercel URL, sign in, upload an image. Then in the playground drag the
width slider and watch the readout: the first request for a given size says
**Computed**, the second says **Cached** and the round trip collapses. If it
never reaches Cached, the edge cache is not working.

Finally confirm purge — the feature most likely to break in a new environment,
because it depends on the origin being able to unlink Nginx's files:

```bash
curl -X POST -H "Authorization: Bearer <token>" $API/api/assets/<id>/purge
# "edgeSupported": true    <- false means the cache directory is not writable
```

Get a token from the browser console while signed in:
`await window.Clerk.session.getToken()`

---

## What to expect on the free tier

**The service sleeps after 15 minutes idle**, and the next request takes 30–60
seconds while it wakes. For a project whose pitch is "watch this drop to three
milliseconds," that first impression is worth avoiding — open the site yourself
a minute before demoing it, or take Render's $7/month Starter tier, which
removes sleeping entirely.

**The cache is ephemeral.** No persistent disk on free, so a redeploy or a sleep
empties the edge cache and it warms again on first use. Caches are meant to be
disposable, so this costs a little latency and nothing else. The variant cache
in R2 is unaffected — a "cold" edge still avoids re-running sharp.

**512 MB RAM.** Nginx, Node and sharp fit comfortably for ordinary photos. A
10 MB image at 4000px is the case that would push it.

**Analytics reset with the container**, since request logs older than the
current instance are still in Atlas but edge-hit ingestion resumes from the end
of a fresh log file. Historic rows survive; the in-flight tail does not.

---

## Updating

Push to your default branch. Both platforms rebuild automatically. Render takes
a few minutes; Vercel is usually under a minute.

---

## If something is wrong

**Render build fails on `COPY server/…`** — the Docker build context is not the
repo root. Set it to `.`.

**Service starts then immediately restarts** — check the logs for `Missing
required environment variable`. Every required key is listed in step 3.

**Sign-in does nothing / "Development mode" badge** — the client and server are
using different Clerk instances, or you are still on `pk_test_`. Both platforms
must carry the same `pk_live_` value.

**Every image request 404s from Vercel** — `VITE_API_BASE_URL` is missing, so
the client is asking Vercel for `/img/…`.

**CORS errors in the console** — `CORS_ORIGIN` on Render does not match the
Vercel URL exactly, including `https://` and no trailing slash.

**`X-Edge-Cache` always MISS** — expected right after a deploy or a wake from
sleep. If it never becomes HIT, check Render's logs for an Nginx error at start.

**`edgeSupported: false` from purge** — the origin cannot reach
`/var/cache/nginx/img`. It should not happen with the supplied image; if you
customised the Dockerfile, check that Node is not running as an unprivileged
user that cannot unlink Nginx's files.

---

## Verified locally

The Render image was built and run with `PORT` injected the way Render does it,
against real R2 and MongoDB. Confirmed working in that shape:

- Nginx binds `$PORT`, origin on a private port, both processes healthy
- `/health`, `/api/*` and `/img/*` all route correctly
- Anonymous and spoofed-header requests rejected with `401`
- Edge cache **MISS → HIT** on both originals and transforms
- Purge scanned and unlinked cache files, and the next request returned to MISS
- Edge-hit ingestion recovered `EDGE_HIT` rows from Nginx's log

What could not be verified from here is Render's own platform behaviour — the
build pipeline, `$PORT` injection in their runtime, and cold starts. Those are
the parts to watch on the first deploy.
