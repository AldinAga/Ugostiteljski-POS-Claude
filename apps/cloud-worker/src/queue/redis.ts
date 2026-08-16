import Redis from 'ioredis';
import { redisConfig } from '../config/index.js';
import { logger } from '../config/logger.js';

/**
 * Redis connection instance
 */
export const redis = new Redis({
  ...redisConfig,
  lazyConnect: true,
});

// Connection event handlers
redis.on('connect', () => {
  logger.info({ host: redisConfig.host, port: redisConfig.port }, 'Redis connecting');
});

redis.on('ready', () => {
  logger.info('Redis connection ready');
});

redis.on('error', (error) => {
  logger.error({ error }, 'Redis connection error');
});

redis.on('close', () => {
  logger.warn('Redis connection closed');
});

redis.on('reconnecting', () => {
  logger.info('Redis reconnecting');
});

/**
 * Connect to Redis
 */
export async function connectRedis(): Promise<void> {
  try {
    await redis.connect();
    logger.info('Redis connection established');
  } catch (error) {
    logger.error({ error }, 'Failed to connect to Redis');
    throw error;
  }
}

/**
 * Disconnect from Redis
 */
export async function disconnectRedis(): Promise<void> {
  try {
    await redis.quit();
    logger.info('Redis connection closed');
  } catch (error) {
    logger.error({ error }, 'Error closing Redis connection');
  }
}

/**
 * Check Redis health
 */
export async function checkRedisHealth(): Promise<{
  status: 'healthy' | 'unhealthy';
  latency_ms: number;
  error?: string;
}> {
  const start = Date.now();
  try {
    await redis.ping();
    return {
      status: 'healthy',
      latency_ms: Date.now() - start,
    };
  } catch (error) {
    return {
      status: 'unhealthy',
      latency_ms: Date.now() - start,
      error: error instanceof Error ? error.message : 'Unknown error',
    };
  }
}
