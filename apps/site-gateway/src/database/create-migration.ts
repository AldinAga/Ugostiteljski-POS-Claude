import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const migrationsDir = path.join(__dirname, 'migrations');

// Ensure migrations directory exists
if (!fs.existsSync(migrationsDir)) {
  fs.mkdirSync(migrationsDir, { recursive: true });
}

const timestamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
const migrationName = process.argv[2] || 'unnamed';
const filename = `${timestamp}_${migrationName}.sql`;
const filepath = path.join(migrationsDir, filename);

const template = `-- Migration: ${migrationName}
-- Created at: ${new Date().toISOString()}

-- Write your migration SQL here

`;

fs.writeFileSync(filepath, template);
console.log(`Created migration: ${filename}`);
