import mongoose from 'mongoose';

import { config } from './env.js';
import { logger } from '../utils/logger.js';

mongoose.set('strictQuery', true);

export async function connectDatabase() {
  mongoose.connection.on('disconnected', () => logger.warn('mongo disconnected'));
  mongoose.connection.on('reconnected', () => logger.info('mongo reconnected'));
  mongoose.connection.on('error', (error) => logger.error('mongo error', error));

  await mongoose.connect(config.mongoUri, {
    serverSelectionTimeoutMS: 10_000,
  });

  logger.info(`mongo connected (db: ${mongoose.connection.name})`);
  return mongoose.connection;
}

export async function disconnectDatabase() {
  await mongoose.disconnect();
}
