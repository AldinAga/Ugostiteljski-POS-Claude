import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { InternalServerErrorException, NotFoundException } from '@nestjs/common';
import { GatewayUpdatesService } from './gateway-updates.service';

const signed = {
  version: '1.2.0',
  channel: 'stable',
  bundleUrl: 'https://cloud.example/updates/stable/site-gateway/1.2.0/bundle-1.2.0.zip',
  bundleSha256: 'a'.repeat(64),
  publishedAt: '2026-12-08T10:00:00Z',
  keyId: 'rel-1',
  signature: 'c2ln',
  bundleBytes: 4,
  nodeAbi: '127',
};

describe('GatewayUpdatesService', () => {
  let dir: string;
  const svc = new GatewayUpdatesService();
  const rel = () => path.join(dir, 'stable', 'site-gateway', '1.2.0');
  const put = (m: unknown, raw?: string) => {
    mkdirSync(rel(), { recursive: true });
    writeFileSync(path.join(rel(), 'manifest.json'), raw ?? JSON.stringify(m));
  };

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'upd-'));
    process.env.UPDATES_DIR = dir;
  });
  afterEach(() => {
    delete process.env.UPDATES_DIR;
    rmSync(dir, { recursive: true, force: true });
  });

  it('404 with a reason when UPDATES_DIR is not set', async () => {
    delete process.env.UPDATES_DIR;
    await expect(svc.manifest('stable', '1.2.0')).rejects.toThrow(/UPDATES_DIR/);
    await expect(svc.manifest('stable', '1.2.0')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('404 when the version was not published', async () => {
    await expect(svc.manifest('stable', '1.2.0')).rejects.toThrow(/nije objavljena/);
  });

  it('serves the signed manifest verbatim', async () => {
    put(signed);
    expect(await svc.manifest('stable', '1.2.0', '127')).toEqual(signed);
  });

  it('404 when nodeAbi does not match', async () => {
    put(signed);
    await expect(svc.manifest('stable', '1.2.0', '115')).rejects.toThrow(/nodeAbi 127/);
  });

  it('refuses an unsigned manifest instead of serving it', async () => {
    const { signature: _s, ...unsigned } = signed;
    put(unsigned);
    await expect(svc.manifest('stable', '1.2.0')).rejects.toThrow(/nije potpisan/);
  });

  it('errors (500, not success) on invalid JSON', async () => {
    put(null, '{ not json');
    await expect(svc.manifest('stable', '1.2.0')).rejects.toBeInstanceOf(InternalServerErrorException);
  });

  it('500 when the manifest disagrees with its path', async () => {
    put({ ...signed, version: '9.9.9' });
    await expect(svc.manifest('stable', '1.2.0')).rejects.toThrow(/ne odgovara putanji/);
  });

  it.each(['../x', '1.0/../../etc', 'a/b', '..'])('rejects traversal in version %s', async (v) => {
    await expect(svc.manifest('stable', v)).rejects.toThrow(/neispravna verzija/);
  });

  it('rejects an unknown channel', async () => {
    await expect(svc.manifest('../stable', '1.2.0')).rejects.toThrow(/Nepoznat kanal/);
  });

  it('bundlePath refuses traversal and any file the manifest does not name', async () => {
    put(signed);
    writeFileSync(path.join(rel(), 'bundle-1.2.0.zip'), 'zip!');
    writeFileSync(path.join(rel(), 'other.zip'), 'x');
    await expect(svc.bundlePath('stable', '1.2.0', '../manifest.json')).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.bundlePath('stable', '1.2.0', '..%2Fx.zip')).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.bundlePath('stable', '1.2.0', 'other.zip')).rejects.toBeInstanceOf(NotFoundException);
    expect((await svc.bundlePath('stable', '1.2.0', 'bundle-1.2.0.zip')).bytes).toBe(4);
  });
});
