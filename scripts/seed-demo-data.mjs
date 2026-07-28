/**
 * Populates the analytics dashboard with real traffic.
 *
 *   node scripts/seed-demo-data.mjs
 *   EDGE=http://localhost:8090 ASSETS=6 node scripts/seed-demo-data.mjs
 *
 * This does not fabricate rows. It uploads generated images through the real
 * API and then issues real requests against them, so every figure on the
 * dashboard comes from the same code path production traffic would take —
 * genuine transforms, genuine edge hits, genuine latencies.
 *
 * The one thing it cannot do is invent history: everything lands in the last
 * few minutes, so use the 1h window to see the time series populated.
 *
 * Requires the stack to be running and `sharp` installed (server/node_modules).
 */
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(here, '../server/package.json'));
const sharp = require('sharp');
const { randomFillSync } = await import('node:crypto');

const EDGE = process.env.EDGE ?? 'http://localhost:8090';

/**
 * Uploads require a signed-in user. Grab a token from the browser console while
 * signed in — `await window.Clerk.session.getToken()` — and pass it as
 * CLERK_TOKEN. The image requests further down need no auth, because public
 * delivery is open.
 */
const TOKEN = process.env.CLERK_TOKEN ?? '';
const ASSET_COUNT = Number(process.env.ASSETS ?? 5);
// Opt-in synthetic history, so the time-series chart has more than one point.
// See backfillHistory() — these rows are generated, not observed.
const BACKFILL_HOURS = process.argv.includes('--backfill')
  ? Number(process.env.BACKFILL_HOURS ?? 48)
  : 0;

// Widths a real gallery would request: a few thumbnails, a couple of hero sizes.
const WIDTHS = [160, 240, 320, 480, 640, 960];
const FORMATS = ['webp', 'jpeg', 'avif'];

const log = (...a) => console.log(...a);

async function makeImage(index) {
  // Noise rather than flat colour, so file sizes and encode times are realistic.
  const width = 900 + index * 120;
  const height = Math.round(width * 0.66);
  const buffer = randomFillSync(Buffer.alloc(width * height * 3));
  return sharp(buffer, { raw: { width, height, channels: 3 } })
    .jpeg({ quality: 86 })
    .toBuffer();
}

async function upload(buffer, index) {
  const form = new FormData();
  form.append('file', new Blob([buffer], { type: 'image/jpeg' }), `demo-${index}.jpg`);

  const response = await fetch(`${EDGE}/api/assets`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}` },
    body: form,
  });

  if (response.status === 401) {
    throw new FriendlyError(
      'Upload rejected (401). Uploads need a Clerk session token.\n' +
        '  Sign in at http://localhost:5173, then in the browser console run:\n' +
        '    await window.Clerk.session.getToken()\n' +
        '  and re-run with:  CLERK_TOKEN=<token> node scripts/seed-demo-data.mjs',
    );
  }
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Upload failed (${response.status}): ${body.slice(0, 200)}`);
  }
  return response.json();
}

/** Zipf-ish: the first asset is far more popular than the last. */
function pickAsset(assets) {
  const r = Math.random() ** 2;
  return assets[Math.min(Math.floor(r * assets.length), assets.length - 1)];
}

/**
 * One traffic request, with the status actually checked.
 *
 * This matters more than it looks: a full run issues ~145 `/img` requests
 * against a default limit of 200 per hour, so a second run inside the hour hits
 * 429s. Ignoring the status would quietly fill the dashboard with requests that
 * were never served — the demo would look broken with nothing explaining why.
 */
/**
 * An error whose message is the whole story — printed without a stack trace,
 * because the reader needs the instructions, not the call site.
 */
class FriendlyError extends Error {}
class RateLimited extends FriendlyError {}

async function hit(url) {
  const response = await fetch(url);
  if (response.status === 429) {
    const reset = response.headers.get('RateLimit')?.match(/reset=(\d+)/)?.[1];
    throw new RateLimited(
      `Rate limited by the origin (429).\n` +
        `  A full run needs ~145 image requests; the default cap is ` +
        `RATE_LIMIT_TRANSFORMS_PER_HOUR=200 per IP.\n` +
        (reset ? `  The window resets in ~${Math.ceil(reset / 60)} min.\n` : '') +
        `  Either wait, or raise the limit for the demo:\n` +
        `    RATE_LIMIT_TRANSFORMS_PER_HOUR=2000 RATE_LIMIT_UPLOADS_PER_HOUR=200 docker compose up -d api`,
    );
  }
  if (!response.ok) {
    throw new Error(`Request failed (${response.status}): ${url}`);
  }
  await response.arrayBuffer();
}

async function main() {
  log(`Seeding demo traffic against ${EDGE}`);

  const health = await fetch(`${EDGE}/health`).catch(() => null);
  if (!health?.ok) {
    console.error(`Cannot reach ${EDGE}. Start the stack first: docker compose up -d`);
    process.exitCode = 1;
    return;
  }

  const assets = [];
  for (let i = 0; i < ASSET_COUNT; i += 1) {
    const buffer = await makeImage(i);
    const asset = await upload(buffer, i);
    assets.push(asset);
    log(`  uploaded ${asset.assetId.slice(0, 8)}  ${(buffer.length / 1024).toFixed(0)}KB`);
  }

  // Pass 1: cold requests, one per distinct rendition. Every one is a MISS that
  // runs sharp, which is what gives the latency comparison something to show.
  log('\nWarming renditions (each one runs a transform)…');
  const urls = [];
  for (const asset of assets) {
    for (const w of WIDTHS.slice(0, 4)) {
      const format = FORMATS[Math.floor(Math.random() * FORMATS.length)];
      const url = `${EDGE}/img/${asset.assetId}?w=${w}&format=${format}&q=80`;
      urls.push(url);
      await hit(url);
    }
  }
  log(`  ${urls.length} renditions built`);

  // Pass 2: repeat traffic, weighted so popular assets dominate the top table.
  // These are edge hits — Nginx answers them without touching Express.
  const REPEATS = urls.length * 6;
  log(`\nReplaying ${REPEATS} requests (these become edge hits)…`);
  for (let i = 0; i < REPEATS; i += 1) {
    const asset = pickAsset(assets);
    const matching = urls.filter((u) => u.includes(asset.assetId));
    const url = matching[Math.floor(Math.random() * matching.length)];
    await hit(url);
  }

  // A few originals too, so ORIGIN_HIT is not empty.
  for (const asset of assets) {
    await hit(`${EDGE}/img/${asset.assetId}`);
  }

  if (BACKFILL_HOURS > 0) {
    await backfillHistory(assets.map((a) => a.assetId));
  }

  log('\nDone. The edge-log ingester polls every 5s — give it a moment, then open');
  log(`the Analytics tab${BACKFILL_HOURS > 0 ? '' : ' and choose the 1h window'}.\n`);
  log('Clean up afterwards with:');
  for (const asset of assets) {
    log(`  curl -X DELETE -H "Authorization: Bearer $CLERK_TOKEN" ${EDGE}/api/assets/${asset.assetId}`);
  }
  if (BACKFILL_HOURS > 0) {
    log('\nAnd to drop the synthetic history:');
    log('  docker compose exec -T mongo mongosh cdn --quiet --eval \\');
    log('    \'db.requestlogs.deleteMany({ synthetic: true })\'');
  }
}

/**
 * Writes synthetic *history* so the time-series chart has a shape.
 *
 * Everything above this point is real traffic through the real stack. This part
 * is not: live requests all land within a couple of minutes, which collapses
 * into a single time bucket and gives a line chart one point. There is no
 * honest way to manufacture yesterday's traffic, so these rows are generated
 * and tagged `synthetic: true` — say so if anyone asks what they are watching,
 * and drop them with the command printed at the end.
 *
 * Goes in through mongosh in the running container, so it needs no published
 * Mongo port and no extra dependency.
 */
async function backfillHistory(assetIds) {
  log(`\nBackfilling ${BACKFILL_HOURS}h of SYNTHETIC history (tagged synthetic:true)…`);

  const script = `
const assetIds = ${JSON.stringify(assetIds)};
const hours = ${BACKFILL_HOURS};
const now = Date.now();
const docs = [];
const pick = (a) => a[Math.floor(Math.random() * a.length)];
const jitter = (base, spread) => Math.max(0, base + (Math.random() - 0.5) * spread);

for (let h = hours; h >= 1; h--) {
  const hourStart = now - h * 3600e3;
  const hourOfDay = new Date(hourStart).getHours();
  // Diurnal shape: quiet overnight, busy mid-afternoon.
  const daily = 0.35 + 0.65 * Math.sin(Math.max(0, (hourOfDay - 6) / 16) * Math.PI);
  const volume = Math.round(jitter(120 * daily, 40 * daily));
  // The cache warms over time, so early hours miss more often.
  const warm = 1 - h / (hours * 1.6);
  const hitRatio = Math.min(0.97, Math.max(0.45, 0.62 + 0.3 * warm + (Math.random() - 0.5) * 0.08));

  for (let i = 0; i < volume; i++) {
    const t = new Date(hourStart + Math.random() * 3600e3);
    const r = Math.random();
    // Weight asset choice so the top-assets table has a clear leader.
    const assetId = assetIds[Math.min(Math.floor(Math.random() ** 2 * assetIds.length), assetIds.length - 1)];
    let cacheResult, latencyMs, bytesServed;
    if (r < hitRatio * 0.93) {
      cacheResult = 'EDGE_HIT';
      latencyMs = Math.round(jitter(1, 2));
      bytesServed = Math.round(jitter(52000, 40000));
    } else if (r < hitRatio) {
      cacheResult = 'ORIGIN_HIT';
      latencyMs = Math.round(jitter(58, 40));
      bytesServed = Math.round(jitter(61000, 45000));
    } else {
      cacheResult = 'MISS';
      latencyMs = Math.round(jitter(620, 420));
      bytesServed = Math.round(jitter(68000, 50000));
    }
    docs.push({ assetId, transformHash: null, cacheResult, bytesServed, latencyMs, timestamp: t, synthetic: true });
  }
}
db.requestlogs.insertMany(docs);
print('inserted ' + docs.length + ' synthetic rows');
`;

  const { spawn } = await import('node:child_process');
  await new Promise((resolve, reject) => {
    const child = spawn(
      'docker',
      ['compose', 'exec', '-T', 'mongo', 'mongosh', 'cdn', '--quiet'],
      { cwd: path.join(here, '..'), stdio: ['pipe', 'inherit', 'inherit'] },
    );
    child.on('error', reject);
    child.on('close', (code) =>
      code === 0 ? resolve() : reject(new Error(`mongosh exited ${code}`)),
    );
    child.stdin.end(script);
  });
}

main().catch((error) => {
  console.error(`\n${error.message}`);
  if (!(error instanceof FriendlyError)) console.error(error.stack ?? '');
  process.exitCode = 1;
});
