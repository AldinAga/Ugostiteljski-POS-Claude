import pino from 'pino';
import type { Config } from '../config/index.js';

export function createLogger(config: Config): pino.Logger {
  const isProduction = config.NODE_ENV === 'production';

  const transport = isProduction
    ? undefined
    : {
        target: 'pino-pretty',
        options: {
          colorize: true,
          translateTime: 'SYS:standard',
          ignore: 'pid,hostname',
        },
      };

  return pino({
    level: config.LOG_LEVEL || 'info',
    transport,
    formatters: {
      level: (label) => ({ level: label }),
    },
    serializers: {
      err: pino.stdSerializers.err,
      error: pino.stdSerializers.err,
    },
  });
}

export type Logger = pino.Logger;
