import { authHeaders } from './auth.js';

const API_BASE = (import.meta.env.VITE_API_BASE_URL ?? '').replace(/\/+$/, '');

/**
 * XMLHttpRequest rather than fetch: it is still the only way to observe
 * upload progress in the browser.
 */
export async function uploadAsset(file, { onProgress, signal, isPrivate } = {}) {
  // Resolved before opening the request: setRequestHeader must run after open()
  // but before send(), and awaiting inside the Promise executor would race that.
  const headers = await authHeaders();

  return new Promise((resolve, reject) => {
    const body = new FormData();
    body.append('file', file);
    if (isPrivate) body.append('isPrivate', 'true');

    const xhr = new XMLHttpRequest();
    xhr.open('POST', `${API_BASE}/api/assets`);
    xhr.responseType = 'json';
    for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value);

    xhr.upload.addEventListener('progress', (event) => {
      if (event.lengthComputable) onProgress?.(event.loaded / event.total);
    });

    xhr.addEventListener('load', () => {
      const payload = xhr.response ?? {};
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(payload);
      } else {
        reject(new UploadError(payload?.error?.message ?? `Upload failed (${xhr.status}).`, xhr.status));
      }
    });

    xhr.addEventListener('error', () => reject(new UploadError('Network error — is the API running?')));
    xhr.addEventListener('timeout', () => reject(new UploadError('Upload timed out.')));
    xhr.addEventListener('abort', () => reject(new UploadError('Upload cancelled.', 0, true)));

    signal?.addEventListener('abort', () => xhr.abort(), { once: true });

    xhr.send(body);
  });
}

export const TRANSFORM_LIMITS = {
  maxDimension: 4000,
  formats: ['jpeg', 'png', 'webp', 'avif'],
};

/**
 * Build the delivery URL for a set of transform params.
 *
 * Two URLs come back on purpose. `fetch` is same-origin in dev so preview
 * requests go through the Vite proxy and never touch CORS; `display` is the
 * absolute URL the API returned, which is the one worth copying and sharing.
 */
export function buildImageUrl(asset, params = {}) {
  const query = new URLSearchParams();
  // Omit empty values so `?w=` never reaches the server, and so the canonical
  // form the server hashes matches what is shown here.
  if (params.w) query.set('w', String(params.w));
  if (params.h) query.set('h', String(params.h));
  if (params.format) {
    query.set('format', params.format);
    // Quality is only meaningful alongside a format; the API rejects it alone.
    if (params.q) query.set('q', String(params.q));
  }

  const suffix = query.toString() ? `?${query}` : '';
  const origin = asset.url.replace(/\/img\/.*$/, '');

  return {
    fetch: `${API_BASE}/img/${asset.assetId}${suffix}`,
    display: `${origin}/img/${asset.assetId}${suffix}`,
    query: query.toString(),
  };
}

/**
 * Load a rendition and report what the server said about it.
 *
 * `cache: 'no-store'` is deliberate: the responses carry `immutable`, so the
 * browser would otherwise answer from its own cache and the X-Cache header
 * would stop reflecting the server's variant cache.
 */
export async function fetchRendition(url, { signal } = {}) {
  const startedAt = performance.now();
  // Sent so the owner can preview their own private assets; public ones ignore
  // it. A plain <img src> cannot carry this, which is what signed URLs are for.
  const response = await fetch(url, {
    cache: 'no-store',
    signal,
    headers: await authHeaders(),
  });
  const elapsedMs = Math.round(performance.now() - startedAt);

  if (!response.ok) {
    const payload = await response.json().catch(() => ({}));
    throw new UploadError(
      payload?.error?.message ?? `Request failed (${response.status}).`,
      response.status,
    );
  }

  const blob = await response.blob();
  return {
    objectUrl: URL.createObjectURL(blob),
    // Two independent layers: the edge HTTP cache (Nginx) in front of the
    // origin's stored-variant cache. Absent when running without the edge.
    edgeCache: response.headers.get('X-Edge-Cache'),
    cache: response.headers.get('X-Cache'),
    contentType: response.headers.get('Content-Type'),
    sizeBytes: blob.size,
    elapsedMs,
  };
}

export class UploadError extends Error {
  constructor(message, status = 0, cancelled = false) {
    super(message);
    this.name = 'UploadError';
    this.status = status;
    this.cancelled = cancelled;
  }
}
