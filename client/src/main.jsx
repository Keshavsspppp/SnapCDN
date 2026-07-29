import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { ClerkProvider } from '@clerk/clerk-react';

import App from './App.jsx';
import './styles.css';

const PUBLISHABLE_KEY = import.meta.env.VITE_CLERK_PUBLISHABLE_KEY;

const root = createRoot(document.getElementById('root'));

// A missing key would otherwise surface as an opaque Clerk crash on first
// render. Say what is wrong and where to fix it instead — and where to fix it
// differs by environment: a deployed build has no .env file to edit, so
// pointing at one sends you looking for something that isn't there.
if (!PUBLISHABLE_KEY) {
  root.render(
    <div className="page">
      <div className="chunk-error" role="alert">
        <p className="chunk-error__title">Clerk is not configured.</p>
        <p className="chunk-error__body">
          {import.meta.env.PROD ? (
            <>
              Set <code>VITE_CLERK_PUBLISHABLE_KEY</code> in this deployment&rsquo;s
              environment variables and redeploy — the value is inlined at build time,
              so adding it without a rebuild changes nothing. The key starts with{' '}
              <code>pk_</code> and comes from your Clerk dashboard under API Keys.
            </>
          ) : (
            <>
              Add <code>VITE_CLERK_PUBLISHABLE_KEY</code> to the <code>.env</code> file at
              the repo root, then restart the dev server. The key starts with{' '}
              <code>pk_test_</code> and comes from your Clerk dashboard under API Keys.
            </>
          )}
        </p>
      </div>
    </div>,
  );
} else {
  root.render(
    <StrictMode>
      <ClerkProvider publishableKey={PUBLISHABLE_KEY} afterSignOutUrl="/">
        <App />
      </ClerkProvider>
    </StrictMode>,
  );
}
