/** Compact byte formatting for stat tiles and axis ticks. */
export function formatBytes(bytes, decimals = 1) {
  if (typeof bytes !== 'number' || Number.isNaN(bytes)) return '—';
  if (bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const exponent = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / 1024 ** exponent;
  return `${value.toFixed(exponent === 0 ? 0 : decimals)} ${units[exponent]}`;
}

/** Splits the value from its unit so a stat tile can size them differently. */
export function splitBytes(bytes) {
  const formatted = formatBytes(bytes);
  const [value, unit = ''] = formatted.split(' ');
  return { value, unit };
}

export function formatPercent(ratio, decimals = 1) {
  if (typeof ratio !== 'number' || Number.isNaN(ratio)) return '—';
  return `${(ratio * 100).toFixed(decimals)}%`;
}

export function formatCount(n) {
  if (typeof n !== 'number' || Number.isNaN(n)) return '—';
  return n.toLocaleString();
}

/**
 * Nginx reports cached responses at 0.000s, so a genuine sub-millisecond edge
 * hit would otherwise render as a bare "0" and read like missing data.
 */
export function formatLatency(ms) {
  if (typeof ms !== 'number' || Number.isNaN(ms)) return '—';
  if (ms === 0) return '<1 ms';
  if (ms < 10) return `${ms.toFixed(1)} ms`;
  return `${Math.round(ms)} ms`;
}

/** Axis tick formatter — the bin width differs per window. */
export function makeTimeFormatter(windowKey) {
  const opts =
    windowKey === '30d'
      ? { month: 'short', day: 'numeric' }
      : windowKey === '7d'
        ? { weekday: 'short', hour: 'numeric' }
        : { hour: '2-digit', minute: '2-digit' };

  return (value) => new Date(value).toLocaleString(undefined, opts);
}
