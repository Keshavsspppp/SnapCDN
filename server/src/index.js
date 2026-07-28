import { createApp } from './app.js';
import { config } from './config/env.js';
import { connectDatabase, disconnectDatabase } from './config/db.js';
import { startEdgeLogIngester, stopEdgeLogIngester } from './services/edgeLogIngester.js';
import { logger } from './utils/logger.js';

async function main() {
  await connectDatabase();

  // Edge hits never reach this process, so they are read from Nginx's log.
  startEdgeLogIngester();

  const app = createApp();
  const server = app.listen(config.port, () => {
    logger.info(`api listening on http://localhost:${config.port} (${config.env})`);
    logger.info(`serving images from ${config.publicBaseUrl}/img/:id`);
  });

  const shutdown = async (signal) => {
    logger.info(`${signal} received, shutting down`);
    stopEdgeLogIngester();
    server.close(async () => {
      await disconnectDatabase();
      process.exit(0);
    });
    // Don't hang forever on in-flight streams.
    setTimeout(() => process.exit(1), 10_000).unref();
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((error) => {
  logger.error('failed to start', error);
  process.exit(1);
});
