import { logger } from './logger.js';

/**
 * Collapses concurrent calls for the same key onto one in-flight promise.
 *
 * Without this, N simultaneous requests for the same uncached variant each
 * fetch the original and each run sharp — N times the CPU and N redundant
 * writes to R2. This is the classic cache stampede, and it is worst exactly
 * when it hurts most: the moment a popular image is first requested.
 *
 * Scope is one process. Behind multiple instances each process collapses its
 * own traffic, so worst case is one transform per instance rather than one per
 * request. Making it global needs a shared lock (Redis SET NX PX + a short
 * retry loop); the interface here is deliberately the same shape so that swap
 * is contained.
 */
export function createSingleflight(name = 'singleflight') {
  const inFlight = new Map();

  function run(key, fn) {
    const existing = inFlight.get(key);
    if (existing) {
      logger.info(`${name}: joined in-flight work for ${key}`);
      return existing;
    }

    // Start the work, then register it. `fn()` is invoked synchronously here so
    // there is no await between the map lookup above and the set below —
    // otherwise two callers could both miss and both start work.
    const promise = (async () => fn())().finally(() => {
      inFlight.delete(key);
    });

    inFlight.set(key, promise);
    return promise;
  }

  run.size = () => inFlight.size;
  return run;
}
