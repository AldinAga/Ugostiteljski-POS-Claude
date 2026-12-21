import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from './index.js';

// env-schema reads `.env` from the working directory. Its reader changed between majors (dotenv in
// 6, Node's parseEnv from 7), so this pins the file syntax the gateway's installer and compose
// files rely on: a major that reads it differently must fail here, not at a restaurant.
describe('loadConfig reads .env', () => {
  const touched = [
    'PORT',
    'HOST',
    'DATA_DIR',
    'CORS_ORIGINS',
    'DEVICE_ID',
    'SITE_ID',
    'LOG_LEVEL',
    'CENTRAL_ADMIN_URL',
    'NODE_ENV',
    'FISCAL_PROFILE_7_API_KEY',
    'GATEWAY_PUBLIC_URL',
    'CLOUD_API_URL',
  ];
  const savedEnv: Record<string, string | undefined> = {};
  const savedCwd = process.cwd();
  let dir: string;

  beforeEach(() => {
    for (const k of touched) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-config-'));
  });

  afterEach(() => {
    process.chdir(savedCwd);
    for (const k of touched) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('parses CRLF lines, quotes, export, spaces, inline comments and typed values', () => {
    const dataDir = path.join(dir, 'data');
    const lines = [
      'PORT=4010',
      `DATA_DIR="${dataDir.replace(/\\/g, '/')}"`,
      "HOST='127.0.0.1'",
      'export DEVICE_ID=dev-123',
      'SITE_ID =  site-9  ',
      'CORS_ORIGINS=http://a.example, http://b.example # trailing comment',
      'LOG_LEVEL=warn',
      '',
    ];
    fs.writeFileSync(path.join(dir, '.env'), lines.join('\r\n'));
    process.chdir(dir);

    const config = loadConfig();

    expect(config.PORT).toBe(4010);
    expect(typeof config.PORT).toBe('number');
    expect(config.HOST).toBe('127.0.0.1');
    expect(config.DEVICE_ID).toBe('dev-123');
    expect(config.SITE_ID).toBe('site-9');
    expect(config.LOG_LEVEL).toBe('warn');
    expect(config.corsOrigins).toEqual(['http://a.example', 'http://b.example']);
    expect(config.dataDir).toBe(dataDir.replace(/\\/g, '/'));
  });

  it('keeps Windows paths with backslashes, bare or in single quotes', () => {
    const lines = [
      `DATA_DIR=${path.join(dir, 'data').replace(/\\/g, '/')}`,
      String.raw`UPDATE_INSTALLS_ROOT=C:\ProgramData\Gate`,
      String.raw`SNAPSHOT_DIR='C:\Program Files\Gate\snapshots'`,
    ];
    fs.writeFileSync(path.join(dir, '.env'), lines.join('\r\n'));
    process.chdir(dir);

    const config = loadConfig();

    expect(config.UPDATE_INSTALLS_ROOT).toBe(String.raw`C:\ProgramData\Gate`);
    expect(config.SNAPSHOT_DIR).toBe(String.raw`C:\Program Files\Gate\snapshots`);
  });

  it('keeps the base64 root keyset with its == padding', () => {
    // base64 of {"a":1}; the installer writes this key from installer-defaults.json
    const keyset = 'eyJhIjoxfQ==';
    fs.writeFileSync(
      path.join(dir, '.env'),
      `DATA_DIR=${path.join(dir, 'data').replace(/\\/g, '/')}\r\nCENTRAL_ADMIN_ROOT_KEYSET=${keyset}\r\n`
    );
    process.chdir(dir);

    expect(loadConfig().CENTRAL_ADMIN_ROOT_KEYSET).toBe(keyset);
  });

  it('reads the first line of a .env that starts with a Notepad BOM', () => {
    fs.writeFileSync(
      path.join(dir, '.env'),
      `\uFEFFPORT=4010\r\nDATA_DIR=${path.join(dir, 'data').replace(/\\/g, '/')}\r\n`
    );
    process.chdir(dir);

    expect(loadConfig().PORT).toBe(4010);
  });

  it('does not expand ${VAR} inside values', () => {
    fs.writeFileSync(
      path.join(dir, '.env'),
      `DATA_DIR=${path.join(dir, 'data').replace(/\\/g, '/')}\nCLOUD_API_URL=http://x.example\nDEVICE_ID=\${CLOUD_API_URL}\n`
    );
    process.chdir(dir);

    expect(loadConfig().DEVICE_ID).toBe('${CLOUD_API_URL}');
  });

  it('lets a variable already in the process win over the .env file', () => {
    fs.writeFileSync(path.join(dir, '.env'), `PORT=4010\nDATA_DIR=${path.join(dir, 'd1')}\n`);
    process.chdir(dir);
    process.env.PORT = '4999';

    expect(loadConfig().PORT).toBe(4999);
    expect(process.env.PORT).toBe('4999');
  });

  it('does not overwrite an empty variable already in the process (dotenv.config() semantics)', () => {
    fs.writeFileSync(
      path.join(dir, '.env'),
      `DATA_DIR=${path.join(dir, 'd1').replace(/\\/g, '/')}\nGATEWAY_PUBLIC_URL=http://from-env\n`
    );
    process.chdir(dir);
    process.env.GATEWAY_PUBLIC_URL = '';

    loadConfig();

    expect(process.env.GATEWAY_PUBLIC_URL).toBe('');
  });

  // Code outside loadConfig reads process.env directly: http-provider.ts resolves a fiscal profile's
  // api_key_ref (FISCAL_PROFILE_<id>_API_KEY, written only to .env), lan-urls.ts reads
  // GATEWAY_PUBLIC_URL. They only work if loadConfig puts .env values into process.env.
  it('puts .env values, including keys the schema does not know, into process.env', () => {
    fs.writeFileSync(
      path.join(dir, '.env'),
      [
        `DATA_DIR=${path.join(dir, 'data').replace(/\\/g, '/')}`,
        'FISCAL_PROFILE_7_API_KEY=secret-from-env',
        'GATEWAY_PUBLIC_URL=http://192.168.1.10:3100',
      ].join('\r\n')
    );
    process.chdir(dir);

    loadConfig();

    expect(process.env.FISCAL_PROFILE_7_API_KEY).toBe('secret-from-env');
    expect(process.env.GATEWAY_PUBLIC_URL).toBe('http://192.168.1.10:3100');
  });

  it('falls back to the schema defaults when there is no .env file', () => {
    process.chdir(dir);
    process.env.DATA_DIR = path.join(dir, 'd2');

    const config = loadConfig();

    expect(config.PORT).toBe(3100);
    expect(config.HOST).toBe('0.0.0.0');
    expect(config.corsOrigins).toEqual(['http://localhost:3000']);
  });
});
