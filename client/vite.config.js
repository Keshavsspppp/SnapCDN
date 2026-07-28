import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv } from 'vite';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const SHARED_ENV = fileURLToPath(new URL('../.env', import.meta.url));

/**
 * Where the dev server proxies `/api` and `/img`.
 *
 * Read from the shared .env as well as the shell, because the shell form is not
 * portable: `VAR=x npm run dev` is bash-only and fails outright in PowerShell,
 * which is the default terminal on Windows. Putting it in .env works the same
 * everywhere. A shell variable still wins if one is set, so CI and one-off
 * overrides keep working.
 */
function resolveApiTarget(mode) {
  const fromFile = loadEnv(mode, REPO_ROOT, 'VITE_').VITE_DEV_API_TARGET;
  return process.env.VITE_DEV_API_TARGET || fromFile || 'http://localhost:8787';
}

/**
 * `envDir` below points at the shared root .env. If that file sets NODE_ENV,
 * Vite applies it to `vite build` and React resolves to its development build:
 * ~2x the bundle, dev-only warning paths, and much slower rendering — with no
 * warning from the build output. Fail loudly rather than ship that.
 */
function assertNoNodeEnvInSharedFile() {
  if (!existsSync(SHARED_ENV)) return;
  if (!/^\s*NODE_ENV\s*=/m.test(readFileSync(SHARED_ENV, 'utf8'))) return;

  throw new Error(
    'Remove the NODE_ENV line from the root .env — Vite reads that file and it ' +
      "forces a development React build into `vite build` output. Put NODE_ENV in " +
      'server/.env instead (Vite never reads it), or set it in the process.',
  );
}

export default defineConfig(({ command, mode }) => {
  if (command === 'build') assertNoNodeEnvInSharedFile();

  const apiTarget = resolveApiTarget(mode);
  if (command === 'serve') {
    console.log(`  ➜  API proxy:  ${apiTarget}`);
  }

  return {
    plugins: [react()],
    // Read the shared .env at the repo root. Only VITE_-prefixed variables are
    // ever inlined into the bundle, so the R2 secrets in that file stay
    // server-side.
    envDir: '..',
    // recharts is only reachable through the lazily-imported dashboard, so
    // Vite's initial dependency scan misses it and only discovers it when you
    // first open Analytics — mid-session. That re-optimization invalidates the
    // `?v=` hashes already in flight, the pending chunk request fails with
    // `504 Outdated Optimize Dep`, and the lazy import rejects. Naming it here
    // gets it pre-bundled at startup so the discovery never happens late.
    optimizeDeps: {
      include: ['recharts'],
    },
    server: {
      port: 5173,
      proxy: {
        '/api': { target: apiTarget, changeOrigin: true },
        '/img': { target: apiTarget, changeOrigin: true },
      },
    },
  };
});
