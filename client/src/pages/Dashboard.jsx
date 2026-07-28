import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  LabelList,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';

import StatTile from '../components/StatTile.jsx';
import StorageSplit from '../components/StorageSplit.jsx';
import { WINDOWS, fetchStats } from '../api/stats.js';
import {
  formatBytes,
  formatCount,
  formatLatency,
  formatPercent,
  makeTimeFormatter,
  splitBytes,
} from '../utils/metrics.js';

const REFRESH_MS = 10_000;

export default function Dashboard() {
  const [windowKey, setWindowKey] = useState('24h');
  const [stats, setStats] = useState(null);
  const [error, setError] = useState(null);
  const [refreshing, setRefreshing] = useState(false);
  const abortRef = useRef(null);

  const load = useCallback(async (key, { quiet } = {}) => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    if (!quiet) setRefreshing(true);
    try {
      const next = await fetchStats(key, { signal: controller.signal });
      setStats(next);
      setError(null);
    } catch (caught) {
      if (caught.name !== 'AbortError') setError(caught.message);
    } finally {
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    load(windowKey);
    // Poll so a screen recording shows the numbers move as traffic arrives.
    const timer = setInterval(() => load(windowKey, { quiet: true }), REFRESH_MS);
    return () => {
      clearInterval(timer);
      abortRef.current?.abort();
    };
  }, [windowKey, load]);

  if (error && !stats) {
    return (
      <div className="dash">
        <p className="alert" role="alert">
          {error}
        </p>
      </div>
    );
  }

  if (!stats) return <div className="dash dash--loading">Loading analytics…</div>;

  const { summary, latency, storage, topAssets, series } = stats;
  const saved = splitBytes(summary.bytesSaved);
  const formatTime = makeTimeFormatter(stats.window.key);

  const latencyData = [
    { name: 'Edge hit', ms: latency.edgeHitMs, detail: 'Served by Nginx from disk' },
    { name: 'Origin hit', ms: latency.originHitMs, detail: 'Stored variant read from R2' },
    { name: 'Miss', ms: latency.missMs, detail: 'sharp ran: decode, resize, encode' },
  ];

  return (
    // Held at reduced opacity while refetching rather than flashing a skeleton.
    <div className={`dash${refreshing ? ' dash--refreshing' : ''}`}>
      {/* One filter row, scoping everything below it. */}
      <div className="dash__bar">
        <div>
          <h2 className="dash__title">Delivery analytics</h2>
          <p className="dash__sub">
            {stats.window.label} · {formatCount(summary.totalRequests)} requests
          </p>
        </div>
        <div className="segmented segmented--sm" role="group" aria-label="Time window">
          {WINDOWS.map((w) => (
            <button
              key={w.key}
              type="button"
              className={`segmented__option${windowKey === w.key ? ' segmented__option--active' : ''}`}
              onClick={() => setWindowKey(w.key)}
              aria-pressed={windowKey === w.key}
            >
              {w.label}
            </button>
          ))}
        </div>
      </div>

      <div className="tiles">
        <StatTile
          label="Cache hit ratio"
          value={formatPercent(summary.hitRatio)}
          tone="accent"
          sub={`${formatCount(summary.cacheHits)} of ${formatCount(summary.totalRequests)} served from cache`}
        />
        <StatTile
          label="Bandwidth from cache"
          value={saved.value}
          unit={saved.unit}
          sub={`${formatCount(summary.edgeHits)} edge · ${formatCount(summary.originHits)} origin`}
        />
        <StatTile
          label="Transforms run"
          value={formatCount(summary.transformsRun)}
          sub={`${formatPercent(1 - summary.hitRatio, 1)} of requests reached sharp`}
        />
        <StatTile
          label="Stored"
          value={splitBytes(storage.totalBytes).value}
          unit={splitBytes(storage.totalBytes).unit}
          sub={`${storage.originalCount} originals · ${storage.variantCount} variants`}
        />
      </div>

      <section className="card">
        <header className="card__head">
          <h3 className="card__title">Cache hit ratio over time</h3>
          <span className="card__note">Share of requests served without a transform</span>
        </header>
        {series.length === 0 ? (
          <Empty />
        ) : (
          <ResponsiveContainer width="100%" height={240}>
            <LineChart data={series} margin={{ top: 8, right: 16, bottom: 4, left: -8 }}>
              <CartesianGrid stroke="var(--viz-grid)" strokeWidth={1} vertical={false} />
              <XAxis
                dataKey="t"
                tickFormatter={formatTime}
                stroke="var(--viz-axis)"
                tick={{ fill: 'var(--viz-muted)', fontSize: 11 }}
                tickLine={false}
                minTickGap={28}
              />
              <YAxis
                domain={[0, 1]}
                tickFormatter={(v) => `${Math.round(v * 100)}%`}
                stroke="var(--viz-axis)"
                tick={{ fill: 'var(--viz-muted)', fontSize: 11 }}
                tickLine={false}
                width={48}
              />
              <Tooltip
                cursor={{ stroke: 'var(--viz-axis)', strokeWidth: 1 }}
                content={<RatioTooltip formatTime={formatTime} />}
              />
              <Line
                type="monotone"
                dataKey="hitRatio"
                stroke="var(--viz-series-1)"
                strokeWidth={2}
                dot={false}
                activeDot={{ r: 4, strokeWidth: 2, stroke: 'var(--surface)' }}
                isAnimationActive={false}
              />
            </LineChart>
          </ResponsiveContainer>
        )}
      </section>

      <div className="dash__row">
        <section className="card">
          <header className="card__head">
            <h3 className="card__title">Latency by serving path</h3>
            <span className="card__note">Average, this window</span>
          </header>
          <ResponsiveContainer width="100%" height={224}>
            <BarChart data={latencyData} margin={{ top: 20, right: 12, bottom: 4, left: -8 }}>
              <CartesianGrid stroke="var(--viz-grid)" strokeWidth={1} vertical={false} />
              <XAxis
                dataKey="name"
                stroke="var(--viz-axis)"
                tick={{ fill: 'var(--viz-muted)', fontSize: 11 }}
                tickLine={false}
              />
              <YAxis
                stroke="var(--viz-axis)"
                tick={{ fill: 'var(--viz-muted)', fontSize: 11 }}
                tickLine={false}
                width={48}
                tickFormatter={(v) => `${v}`}
              />
              <Tooltip cursor={{ fill: 'var(--viz-cursor)' }} content={<LatencyTooltip />} />
              {/* One measure across three categories, so one colour for every
                  bar — shading by value would double-encode bar length.
                  minPointSize keeps the edge-hit bar visible: Nginx logs cached
                  responses at 0.000s, and a zero-height bar would silently drop
                  the most important comparison in the chart. */}
              <Bar
                dataKey="ms"
                radius={[4, 4, 0, 0]}
                maxBarSize={64}
                minPointSize={3}
                isAnimationActive={false}
              >
                {latencyData.map((entry) => (
                  <Cell key={entry.name} fill="var(--viz-series-1)" />
                ))}
                <LabelList
                  dataKey="ms"
                  position="top"
                  offset={8}
                  formatter={formatLatency}
                  style={{ fill: 'var(--text)', fontSize: 11, fontWeight: 500 }}
                />
              </Bar>
            </BarChart>
          </ResponsiveContainer>
        </section>

        <section className="card">
          <header className="card__head">
            <h3 className="card__title">Storage</h3>
            <span className="card__note">Originals vs derived renditions</span>
          </header>
          <StorageSplit storage={storage} />
        </section>
      </div>

      <section className="card">
        <header className="card__head">
          <h3 className="card__title">Most requested assets</h3>
          <span className="card__note">Top {topAssets.length} this window</span>
        </header>
        {topAssets.length === 0 ? (
          <Empty />
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Asset</th>
                  <th scope="col">Type</th>
                  <th scope="col" className="num">Requests</th>
                  <th scope="col" className="num">Hit ratio</th>
                  <th scope="col" className="num">Served</th>
                  <th scope="col" className="num">Avg latency</th>
                </tr>
              </thead>
              <tbody>
                {topAssets.map((row) => (
                  <tr key={row.assetId}>
                    <td>
                      <code className="table__id">{row.assetId.slice(0, 8)}</code>
                      {row.deleted ? <span className="pill">deleted</span> : null}
                      {row.isPrivate ? <span className="pill">private</span> : null}
                    </td>
                    <td className="table__dim">
                      {row.mimeType ? row.mimeType.replace('image/', '') : '—'}
                      {row.width ? ` · ${row.width}×${row.height}` : ''}
                    </td>
                    <td className="num">{formatCount(row.requests)}</td>
                    <td className="num">
                      <span className="ratio">
                        <span className="ratio__track" aria-hidden="true">
                          <span
                            className="ratio__fill"
                            style={{ width: `${Math.round(row.hitRatio * 100)}%` }}
                          />
                        </span>
                        {formatPercent(row.hitRatio, 0)}
                      </span>
                    </td>
                    <td className="num">{formatBytes(row.bytes)}</td>
                    <td className="num">{formatLatency(row.avgLatencyMs)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

function RatioTooltip({ active, payload, formatTime }) {
  if (!active || !payload?.length) return null;
  const point = payload[0].payload;
  return (
    <div className="tip">
      <div className="tip__head">{formatTime(point.t)}</div>
      <Row label="Hit ratio" value={formatPercent(point.hitRatio)} />
      <Row label="Requests" value={formatCount(point.requests)} />
      <Row label="Edge hits" value={formatCount(point.edgeHits)} />
      <Row label="Misses" value={formatCount(point.misses)} />
      <Row label="From cache" value={formatBytes(point.savedBytes)} />
    </div>
  );
}

function LatencyTooltip({ active, payload }) {
  if (!active || !payload?.length) return null;
  const point = payload[0].payload;
  return (
    <div className="tip">
      <div className="tip__head">{point.name}</div>
      <Row label="Average" value={formatLatency(point.ms)} />
      <div className="tip__note">{point.detail}</div>
    </div>
  );
}

function Row({ label, value }) {
  return (
    <div className="tip__row">
      <span>{label}</span>
      <strong>{value}</strong>
    </div>
  );
}

function Empty() {
  return (
    <p className="empty">
      No requests in this window yet. Upload an image and request a few transforms —
      or run <code>scripts/seed-demo-data.mjs</code>.
    </p>
  );
}
