import { authHeaders } from './auth.js';

const API_BASE = (import.meta.env.VITE_API_BASE_URL ?? '').replace(/\/+$/, '');

export const WINDOWS = [
  { key: '1h', label: '1h' },
  { key: '24h', label: '24h' },
  { key: '7d', label: '7d' },
  { key: '30d', label: '30d' },
];

export async function fetchStats(windowKey, { signal } = {}) {
  const response = await fetch(`${API_BASE}/api/stats?window=${windowKey}`, {
    cache: 'no-store',
    signal,
    headers: await authHeaders(),
  });

  if (!response.ok) {
    const payload = await response.json().catch(() => ({}));
    throw new Error(payload?.error?.message ?? `Could not load stats (${response.status}).`);
  }

  return response.json();
}
