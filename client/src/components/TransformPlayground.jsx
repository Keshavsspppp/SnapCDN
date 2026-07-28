import { useEffect, useMemo, useRef, useState } from 'react';

import { TRANSFORM_LIMITS, UploadError, buildImageUrl, fetchRendition } from '../api/assets.js';
import { formatBytes } from '../utils/format.js';

const FORMATS = [
  { value: '', label: 'Original' },
  ...TRANSFORM_LIMITS.formats.map((f) => ({ value: f, label: f.toUpperCase() })),
];

const DEFAULTS = { w: 0, h: 0, format: '', q: 80 };

export default function TransformPlayground({ asset }) {
  const [params, setParams] = useState(DEFAULTS);
  const [rendition, setRendition] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(false);
  const [copied, setCopied] = useState(false);
  const [natural, setNatural] = useState(null);
  // Fixes the scale for the latency bar. Held across requests so a later cache
  // hit is measured against the cold encode that came before it — the drop is
  // only legible if the baseline stops moving.
  const [slowestMs, setSlowestMs] = useState(0);

  const urls = useMemo(() => buildImageUrl(asset, params), [asset, params]);

  // Debounced so dragging a slider does not fire a request per pixel — each
  // one can cost a real transform on the server.
  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;

    const timer = setTimeout(async () => {
      setLoading(true);
      try {
        const next = await fetchRendition(urls.fetch, { signal: controller.signal });
        if (cancelled) {
          URL.revokeObjectURL(next.objectUrl);
          return;
        }
        setRendition(next);
        setSlowestMs((worst) => Math.max(worst, next.elapsedMs));
        setError(null);
      } catch (caught) {
        if (cancelled || caught.name === 'AbortError') return;
        setError(caught instanceof UploadError ? caught.message : 'Could not load the image.');
        setRendition(null);
      } finally {
        if (!cancelled) setLoading(false);
      }
    }, 300);

    return () => {
      cancelled = true;
      controller.abort();
      clearTimeout(timer);
    };
  }, [urls.fetch]);

  // Release the previous blob only once a new one has replaced it.
  const previous = useRef(null);
  useEffect(() => {
    if (previous.current && previous.current !== rendition?.objectUrl) {
      URL.revokeObjectURL(previous.current);
    }
    previous.current = rendition?.objectUrl ?? null;
  }, [rendition]);
  useEffect(() => () => previous.current && URL.revokeObjectURL(previous.current), []);

  useEffect(() => {
    if (!copied) return undefined;
    const timer = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(timer);
  }, [copied]);

  const set = (key) => (value) => setParams((current) => ({ ...current, [key]: value }));
  const isOriginal = params.format === '';

  return (
    <section className="playground">
      <header className="playground__header">
        <h2 className="playground__title">Transform playground</h2>
        <button
          type="button"
          className="button button--ghost button--sm"
          onClick={() => setParams(DEFAULTS)}
          disabled={paramsAreDefault(params)}
        >
          Reset
        </button>
      </header>

      <div className="controls">
        <Slider
          label="Width"
          value={params.w}
          onChange={set('w')}
          max={TRANSFORM_LIMITS.maxDimension}
          autoLabel="auto"
        />
        <Slider
          label="Height"
          value={params.h}
          onChange={set('h')}
          max={TRANSFORM_LIMITS.maxDimension}
          autoLabel="auto"
        />

        <div className="control">
          <div className="control__head">
            <label className="control__label" htmlFor="format">
              Format
            </label>
            <span className="control__value">{isOriginal ? asset.mimeType : params.format}</span>
          </div>
          <div className="segmented" role="group" aria-label="Output format">
            {FORMATS.map((option) => (
              <button
                key={option.value}
                type="button"
                id={option.value === '' ? 'format' : undefined}
                className={`segmented__option${params.format === option.value ? ' segmented__option--active' : ''}`}
                onClick={() => set('format')(option.value)}
                aria-pressed={params.format === option.value}
              >
                {option.label}
              </button>
            ))}
          </div>
        </div>

        <div className={`control${isOriginal ? ' control--disabled' : ''}`}>
          <div className="control__head">
            <label className="control__label" htmlFor="quality">
              Quality
            </label>
            <span className="control__value tabular">
              {isOriginal ? 'n/a' : params.q}
            </span>
          </div>
          <input
            id="quality"
            type="range"
            min={1}
            max={100}
            value={params.q}
            disabled={isOriginal}
            onChange={(event) => set('q')(Number(event.target.value))}
          />
          {isOriginal ? (
            <p className="control__hint">Pick a format to enable quality.</p>
          ) : null}
        </div>
      </div>

      <div className="url-bar">
        <code className="url-bar__text" title={urls.display}>
          {urls.display}
        </code>
        <button
          type="button"
          className="button button--sm"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(urls.display);
              setCopied(true);
            } catch {
              setCopied(false);
            }
          }}
        >
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>

      <div className={`viewer${loading ? ' viewer--loading' : ''}`}>
        {rendition ? (
          <img
            className="viewer__image"
            src={rendition.objectUrl}
            alt="Transformed result"
            onLoad={(event) =>
              setNatural({
                width: event.target.naturalWidth,
                height: event.target.naturalHeight,
              })
            }
          />
        ) : null}
        {loading ? <div className="viewer__spinner" aria-label="Loading" /> : null}
      </div>

      {error ? (
        <p className="alert" role="alert">
          {error}
        </p>
      ) : (
        <Readout rendition={rendition} natural={natural} slowestMs={slowestMs} />
      )}
    </section>
  );
}

/**
 * The signature element: what this request actually cost.
 *
 * The whole project exists to make one number small, so that number is the
 * loudest thing on the panel. The bar underneath measures this request against
 * the slowest one seen in this session, which turns an abstract "cache hit"
 * into a visible collapse — a cold AVIF encode runs ~1.6s against ~3ms served
 * from the edge.
 *
 * Nginx reports more than HIT/MISS — EXPIRED, STALE, UPDATING, REVALIDATED and
 * BYPASS all mean "it went to the origin", so only a literal HIT counts as
 * cached.
 */
function Readout({ rendition, natural, slowestMs }) {
  // `||` not `??`: a header present but empty is as good as absent here, and
  // `??` would let an empty string through to render as a blank field.
  const edge = rendition?.edgeCache || null;
  const origin = rendition?.cache || null;
  const ms = rendition?.elapsedMs ?? null;

  const servedByEdge = edge === 'HIT';
  const servedByOrigin = !servedByEdge && origin === 'HIT';
  const cached = servedByEdge || servedByOrigin;
  const ran = origin === 'MISS';

  const state = !rendition
    ? { word: '—', detail: 'Waiting for a request', tone: 'idle' }
    : servedByEdge
      ? { word: 'Cached', detail: 'Served by Nginx — the origin was never contacted', tone: 'cached' }
      : servedByOrigin
        ? { word: 'Stored', detail: 'Origin had this rendition already — sharp did not run', tone: 'cached' }
        : ran
          ? { word: 'Computed', detail: 'sharp decoded, resized and re-encoded this image', tone: 'computed' }
          : { word: 'Original', detail: 'No transform requested — the source bytes, untouched', tone: 'idle' };

  // Relative to the slowest request this session, so the bar has a stable scale.
  const width = ms !== null && slowestMs > 0 ? Math.max((ms / slowestMs) * 100, 1.5) : 0;

  return (
    <div className={`readout readout--${state.tone}`}>
      <div className="readout__main">
        <div className="readout__state">
          <span className="eyebrow">This request</span>
          <strong className="readout__word">{state.word}</strong>
          <span className="readout__detail">{state.detail}</span>
        </div>
        <div className="readout__time">
          <span className="eyebrow">Round trip</span>
          <span className="readout__ms">
            {ms === null ? '—' : ms}
            <span className="readout__unit">ms</span>
          </span>
        </div>
      </div>

      <div className="readout__scale" aria-hidden="true">
        <div className="readout__bar" style={{ width: `${width}%` }} />
      </div>

      <dl className="facts facts--readout">
        <div>
          <dt>Edge</dt>
          <dd>{edge ?? 'direct'}</dd>
        </div>
        <div>
          <dt>Origin</dt>
          <dd>{origin ?? 'original'}</dd>
        </div>
        <div>
          <dt>Output</dt>
          <dd>{natural ? `${natural.width}×${natural.height}` : '—'}</dd>
        </div>
        <div>
          <dt>Size</dt>
          <dd>{rendition ? formatBytes(rendition.sizeBytes) : '—'}</dd>
        </div>
      </dl>
    </div>
  );
}

function Slider({ label, value, onChange, max, autoLabel }) {
  const id = `slider-${label.toLowerCase()}`;
  return (
    <div className="control">
      <div className="control__head">
        <label className="control__label" htmlFor={id}>
          {label}
        </label>
        <span className="control__value tabular">{value === 0 ? autoLabel : `${value}px`}</span>
      </div>
      <input
        id={id}
        type="range"
        min={0}
        max={max}
        step={10}
        value={value}
        onChange={(event) => onChange(Number(event.target.value))}
      />
    </div>
  );
}

function paramsAreDefault(params) {
  return params.w === 0 && params.h === 0 && params.format === '' && params.q === 80;
}
