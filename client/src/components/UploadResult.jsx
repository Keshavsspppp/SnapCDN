import { useEffect, useState } from 'react';

import { formatBytes } from '../utils/format.js';

export default function UploadResult({ result, onReset }) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return undefined;
    const timer = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(timer);
  }, [copied]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(result.url);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };

  return (
    <div className="stage__body">
      <div className="result__header">
        <span className="badge badge--ok">Uploaded</span>
        {result.deduped ? (
          <span className="badge badge--muted" title="Identical bytes were already stored, so no new object was written.">
            deduplicated
          </span>
        ) : null}
        {result.isPrivate ? <span className="badge badge--muted">private</span> : null}
      </div>

      <label className="field">
        <span className="field__label">Asset URL</span>
        <div className="field__row">
          <input className="field__input" readOnly value={result.url} onFocus={(e) => e.target.select()} />
          <button type="button" className="button" onClick={copy}>
            {copied ? 'Copied' : 'Copy'}
          </button>
        </div>
      </label>

      <dl className="facts">
        <div>
          <dt>Asset ID</dt>
          <dd className="mono">{result.assetId}</dd>
        </div>
        <div>
          <dt>Type</dt>
          <dd>{result.mimeType}</dd>
        </div>
        <div>
          <dt>Size</dt>
          <dd>{formatBytes(result.sizeBytes)}</dd>
        </div>
        <div>
          <dt>Dimensions</dt>
          <dd>{result.width && result.height ? `${result.width} × ${result.height}` : '—'}</dd>
        </div>
      </dl>

      <div className="result__actions">
        <a className="button button--ghost" href={result.url} target="_blank" rel="noreferrer">
          Open
        </a>
        <button type="button" className="button button--ghost" onClick={onReset}>
          Upload another
        </button>
      </div>
    </div>
  );
}
