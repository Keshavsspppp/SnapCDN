import { Component } from 'react';

/**
 * Catches failures from lazily-loaded routes.
 *
 * A `React.lazy` import that rejects throws during render, and with no boundary
 * above it that unmounts the entire app — a blank page, with the real cause only
 * visible in the console. The realistic triggers are all transient: Vite
 * re-optimizing a dependency mid-session (`504 Outdated Optimize Dep`), a deploy
 * replacing hashed chunk filenames while a tab is open, or a dropped connection.
 *
 * Reloading is the correct recovery for every one of them, since the failure is
 * a stale URL rather than broken code — so the fallback offers exactly that
 * instead of stranding the user.
 */
export default class ChunkErrorBoundary extends Component {
  state = { error: null };

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error) {
    console.error('Failed to load a lazily-imported view:', error);
  }

  render() {
    if (!this.state.error) return this.props.children;

    return (
      <div className="chunk-error" role="alert">
        <p className="chunk-error__title">This view could not be loaded.</p>
        <p className="chunk-error__body">
          Usually a stale build cached by the browser. Reloading fixes it.
        </p>
        <button type="button" className="button" onClick={() => window.location.reload()}>
          Reload
        </button>
      </div>
    );
  }
}
