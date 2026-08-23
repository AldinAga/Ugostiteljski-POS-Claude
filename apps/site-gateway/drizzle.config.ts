import type { Config } from 'drizzle-kit';
import { loadConfig } from './src/config/index.js';

const config = loadConfig();

export default {
  schema: './src/database/schema.ts',
  out: './drizzle',
  driver: 'better-sqlite',
  dbCredentials: {
    filename: config.database.filename,
  },
} satisfies Config;
