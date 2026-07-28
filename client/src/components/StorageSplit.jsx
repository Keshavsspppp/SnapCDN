import { formatBytes } from '../utils/metrics.js';

/**
 * Part-to-whole across two segments. Hand-rolled rather than a charting
 * primitive so the 2px surface gap between fills is exact, and so both segments
 * carry a direct label instead of relying on a tooltip.
 */
export default function StorageSplit({ storage }) {
  const total = storage.totalBytes || 1;
  const originalPct = (storage.originalBytes / total) * 100;
  const variantPct = (storage.variantBytes / total) * 100;

  const rows = [
    {
      key: 'originals',
      label: 'Originals',
      bytes: storage.originalBytes,
      count: storage.originalCount,
      pct: originalPct,
    },
    {
      key: 'variants',
      label: 'Variants',
      bytes: storage.variantBytes,
      count: storage.variantCount,
      pct: variantPct,
    },
  ];

  return (
    <div className="split">
      <div
        className="split__bar"
        role="img"
        aria-label={`Storage: ${formatBytes(storage.originalBytes)} originals, ${formatBytes(storage.variantBytes)} variants`}
      >
        {rows.map((row) => (
          <div
            key={row.key}
            className={`split__seg split__seg--${row.key}`}
            style={{ width: `${Math.max(row.pct, row.bytes > 0 ? 2 : 0)}%` }}
          />
        ))}
      </div>

      <dl className="split__legend">
        {rows.map((row) => (
          <div key={row.key} className="split__item">
            <span className={`swatch swatch--${row.key}`} aria-hidden="true" />
            <dt>{row.label}</dt>
            <dd>
              <strong>{formatBytes(row.bytes)}</strong>
              <span className="split__count">
                {row.count} file{row.count === 1 ? '' : 's'}
              </span>
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
