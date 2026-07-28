import cors from 'cors';
import express from 'express';
import mongoose from 'mongoose';

import { config } from './config/env.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js';
import { clerkSession, resolveOwner } from './middleware/owner.js';
import { assetRoutes } from './routes/assetRoutes.js';
import { imageRoutes } from './routes/imageRoutes.js';
import { statsRoutes } from './routes/statsRoutes.js';

export function createApp() {
  const app = express();

  app.disable('x-powered-by');

  // An exact hop count, never `true`. With `true` Express takes the leftmost
  // X-Forwarded-For entry, which the client writes — so any caller could rotate
  // that header and get an unlimited number of rate-limit buckets.
  app.set('trust proxy', config.trustProxyHops);

  app.use(
    cors({
      origin: config.corsOrigin.includes('*') ? true : config.corsOrigin,
      // Authorization carries the Clerk session token; credentials allow the
      // Clerk cookie through on same-site requests.
      allowedHeaders: ['Content-Type', 'Authorization'],
      credentials: true,
      // So a browser can read these on /img responses — the playground shows
      // both cache layers. X-Edge-Cache is added by Nginx, but the allowlist
      // still has to come from here or the browser hides it cross-origin.
      exposedHeaders: [
        'ETag',
        'Content-Length',
        'X-Cache',
        'X-Edge-Cache',
        'RateLimit',
        'RateLimit-Policy',
      ],
    }),
  );
  app.use(express.json({ limit: '64kb' }));

  // Mounted before Clerk on purpose. This is the container's liveness probe:
  // it must report whether the process is up, not whether auth is configured.
  // Behind the middleware a bad Clerk key made /health 500, which marked the
  // container unhealthy and stopped the edge from starting at all.
  app.get('/health', (_req, res) => {
    res.json({
      status: 'ok',
      mongo: mongoose.connection.readyState === 1 ? 'connected' : 'disconnected',
      uptimeSeconds: Math.round(process.uptime()),
    });
  });

  // An API has no homepage, so `/` used to answer with the generic 404. That is
  // correct but reads as broken to anyone who pastes the API host into a
  // browser — which people do. Say what this service is and where the app
  // lives instead.
  app.get('/', (_req, res) => {
    res.json({
      service: 'image-cdn',
      status: 'ok',
      description:
        'API only — there is no page here. Images are served from /img/:id; the interface is a separate deployment.',
      app: config.appUrl || null,
      endpoints: {
        health: '/health',
        upload: 'POST /api/assets',
        deliver: 'GET /img/:id?w=&h=&format=&q=',
        stats: 'GET /api/stats',
      },
      docs: 'https://github.com/Keshavssppp/SnapCDN',
    });
  });

  // Verifies a Clerk session if one is present and attaches it to the request.
  // It does not reject anonymous callers — /img has to stay open for public
  // images — so individual routes opt in with requireOwner.
  app.use(clerkSession());
  app.use(resolveOwner);

  app.use('/api/assets', assetRoutes);
  app.use('/api/stats', statsRoutes);
  app.use('/img', imageRoutes);

  app.use(notFoundHandler);
  // Express 5 forwards rejected promises from handlers here automatically.
  app.use(errorHandler);

  return app;
}
