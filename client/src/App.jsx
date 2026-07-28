import { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import {
  SignInButton,
  SignedIn,
  SignedOut,
  UserButton,
  useAuth,
} from '@clerk/clerk-react';

import ChunkErrorBoundary from './components/ChunkErrorBoundary.jsx';
import Dropzone from './components/Dropzone.jsx';
import TransformPlayground from './components/TransformPlayground.jsx';
import UploadResult from './components/UploadResult.jsx';
import { UploadError, uploadAsset } from './api/assets.js';
import { setTokenGetter } from './api/auth.js';
import { formatBytes } from './utils/format.js';

// Split out so recharts loads only when the dashboard is opened.
const Dashboard = lazy(() => import('./pages/Dashboard.jsx'));

// Mirrors MAX_UPLOAD_BYTES on the server. The server is authoritative; this
// only saves a doomed 10MB round trip.
const MAX_BYTES = 10 * 1024 * 1024;

export default function App() {
  // Hash routing rather than a router dependency — two views, and the URL still
  // changes, which matters when screen-recording a walkthrough.
  const [route, setRoute] = useState(() => window.location.hash.replace('#', '') || 'upload');

  useEffect(() => {
    const onHash = () => setRoute(window.location.hash.replace('#', '') || 'upload');
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  // Hand Clerk's token getter to the API layer, which is plain functions and
  // cannot use hooks. Re-registered if the identity changes.
  const { getToken, isLoaded } = useAuth();
  useEffect(() => {
    setTokenGetter(getToken);
  }, [getToken]);

  const isAnalytics = route === 'analytics';

  return (
    <div className={`page${isAnalytics ? ' page--wide' : ''}`}>
      <header className="header">
        <div className="header__mark" aria-hidden="true" />
        <div className="header__text">
          <h1 className="header__title">Image CDN</h1>
          <p className="header__subtitle">
            Magic-byte validated, sha256 deduplicated, transformed on demand, cached at the edge.
          </p>
        </div>
        <SignedIn>
          <nav className="nav" aria-label="Views">
            <a
              className={`nav__link${route === 'upload' ? ' nav__link--active' : ''}`}
              href="#upload"
            >
              Upload
            </a>
            <a
              className={`nav__link${route === 'analytics' ? ' nav__link--active' : ''}`}
              href="#analytics"
            >
              Analytics
            </a>
          </nav>
          <div className="header__user">
            <UserButton afterSignOutUrl="/" />
          </div>
        </SignedIn>
      </header>

      {/* Held until Clerk has restored the session, otherwise a returning user
          sees the signed-out screen flash before being recognised. */}
      {!isLoaded ? (
        <div className="dash dash--loading">Loading…</div>
      ) : (
        <>
          <SignedOut>
            <SignInGate />
          </SignedOut>

          <SignedIn>
            {isAnalytics ? (
              // recharts is ~200KB gzipped; the upload flow should not pay for
              // it. The boundary matters here: a rejected lazy import throws
              // during render and would otherwise blank the whole app.
              <ChunkErrorBoundary>
                <Suspense fallback={<div className="dash dash--loading">Loading analytics…</div>}>
                  <Dashboard />
                </Suspense>
              </ChunkErrorBoundary>
            ) : (
              <UploadView />
            )}
          </SignedIn>
        </>
      )}

      <footer className="footer">
        Nginx edge cache · Express origin · MongoDB · Cloudflare R2 · sharp
      </footer>
    </div>
  );
}

function SignInGate() {
  return (
    <main className="panel gate">
      <span className="eyebrow">Image delivery</span>
      <h2 className="gate__title">Upload once. Serve every size.</h2>
      <p className="gate__body">
        Ask for a width, a format, a quality — the first request builds it, every
        request after is served from cache. Sign in to upload your own.
      </p>
      <SignInButton mode="modal">
        <button type="button" className="button">
          Sign in
        </button>
      </SignInButton>

      {/* Doubles as the pipeline, in order. Mono so the first screen already
          speaks the language the rest of the interface uses. */}
      <ul className="gate__spec">
        <li>Validated by magic bytes</li>
        <li>Deduplicated by sha256</li>
        <li>Transformed on demand</li>
        <li>Cached at the edge</li>
      </ul>
    </main>
  );
}

function UploadView() {
  const [status, setStatus] = useState('idle'); // idle | uploading | processing | done | error
  const [progress, setProgress] = useState(0);
  const [preview, setPreview] = useState(null);
  const [result, setResult] = useState(null);
  const [error, setError] = useState(null);
  const abortRef = useRef(null);

  // Object URLs leak memory until revoked. Revoking in the cleanup covers both
  // replacing a preview and unmounting.
  useEffect(() => {
    if (!preview) return undefined;
    return () => URL.revokeObjectURL(preview);
  }, [preview]);

  const reset = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setStatus('idle');
    setProgress(0);
    setResult(null);
    setError(null);
    setPreview(null);
  }, []);

  const handleFile = useCallback(async (file) => {
    if (!file.type.startsWith('image/')) {
      setStatus('error');
      setError('That file is not an image.');
      return;
    }
    if (file.size > MAX_BYTES) {
      setStatus('error');
      setError(`${formatBytes(file.size)} is over the 10MB limit.`);
      return;
    }

    setPreview(URL.createObjectURL(file));
    setResult(null);
    setError(null);
    setProgress(0);
    setStatus('uploading');

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const asset = await uploadAsset(file, {
        signal: controller.signal,
        onProgress: (ratio) => {
          setProgress(ratio);
          // Bytes are sent; the server is now hashing, sniffing and storing.
          if (ratio >= 1) setStatus('processing');
        },
      });
      setResult({ ...asset, fileName: file.name });
      setStatus('done');
    } catch (caught) {
      if (caught instanceof UploadError && caught.cancelled) {
        reset();
        return;
      }
      setError(caught.message ?? 'Upload failed.');
      setStatus('error');
    } finally {
      abortRef.current = null;
    }
  }, [reset]);

  const busy = status === 'uploading' || status === 'processing';

  return (
    <main className="panel">
        {status === 'idle' || status === 'error' ? (
          <Dropzone onFile={handleFile} disabled={false} />
        ) : (
          <div className="stage">
            {/* Once the upload lands the playground renders the delivered
                image, so the local preview would just be a duplicate. */}
            {preview && busy ? <img className="stage__preview" src={preview} alt="" /> : null}

            {busy ? (
              <div className="stage__body">
                <div className="progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(progress * 100)}>
                  <div
                    className={`progress__bar${status === 'processing' ? ' progress__bar--pulse' : ''}`}
                    style={{ width: `${Math.max(progress * 100, 3)}%` }}
                  />
                </div>
                <div className="stage__meta">
                  <span>{status === 'processing' ? 'Processing on the server…' : 'Uploading…'}</span>
                  <span className="tabular">{Math.round(progress * 100)}%</span>
                </div>
                <button type="button" className="button button--ghost" onClick={reset}>
                  Cancel
                </button>
              </div>
            ) : null}

            {status === 'done' && result ? (
              <>
                <UploadResult result={result} onReset={reset} />
                <TransformPlayground asset={result} />
              </>
            ) : null}
          </div>
        )}

      {error ? (
        <p className="alert" role="alert">
          {error}
        </p>
      ) : null}
    </main>
  );
}
