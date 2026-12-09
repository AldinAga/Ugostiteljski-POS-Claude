import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { promises as fsp } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { InternalServerErrorException, NotFoundException } from '@nestjs/common';
import { GatewayUpdatesController } from './gateway-updates.controller';
import { GatewayUpdatesService, ManifestBusyException } from './gateway-updates.service';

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

  it('503 (retryable) on unparseable JSON, 500 on structurally invalid JSON', async () => {
    put(null, '{ not json');
    await expect(svc.manifest('stable', '1.2.0')).rejects.toBeInstanceOf(ManifestBusyException);
    put({ version: '1.2.0' });
    const e = await svc.manifest('stable', '1.2.0').catch((x) => x);
    expect(e).toBeInstanceOf(InternalServerErrorException);
    expect(e).not.toBeInstanceOf(ManifestBusyException);
  });

  it('refuses a manifest over 64 KiB with 500 without reading it', async () => {
    put(null, JSON.stringify({ ...signed, pad: 'x'.repeat(70 * 1024) }));
    await expect(svc.manifest('stable', '1.2.0')).rejects.toThrow(/prevelik/);
  });

  it('does not leak the server path when manifest.json cannot be read', async () => {
    mkdirSync(path.join(rel(), 'manifest.json'), { recursive: true }); // a directory: readFile -> EISDIR
    const e = await svc.manifest('stable', '1.2.0').catch((x) => x);
    expect(e).toBeInstanceOf(InternalServerErrorException);
    expect(e.message).toBe('Manifest se ne može pročitati.');
    expect(JSON.stringify(e.getResponse())).not.toContain(dir);
  });

  it('bundlePath: 404 when the bundle is not a regular file', async () => {
    put(signed);
    mkdirSync(path.join(rel(), 'bundle-1.2.0.zip'));
    await expect(svc.bundlePath('stable', '1.2.0', 'bundle-1.2.0.zip')).rejects.toBeInstanceOf(
      NotFoundException
    );
  });

  it('bundlePath: 500 when the size on disk differs from bundleBytes', async () => {
    put(signed);
    writeFileSync(path.join(rel(), 'bundle-1.2.0.zip'), 'zip!!!');
    await expect(svc.bundlePath('stable', '1.2.0', 'bundle-1.2.0.zip')).rejects.toThrow(
      /ne odgovara manifestu/
    );
  });

  it('bundlePath: size is not checked when the manifest has no bundleBytes', async () => {
    const { bundleBytes: _b, ...noBytes } = signed;
    put(noBytes);
    writeFileSync(path.join(rel(), 'bundle-1.2.0.zip'), 'zip!!!');
    expect((await svc.bundlePath('stable', '1.2.0', 'bundle-1.2.0.zip')).bytes).toBe(6);
  });

  it('controller: Retry-After on 503, attachment + no-store on the bundle', async () => {
    const ctl = new GatewayUpdatesController(svc);
    const res = { setHeader: jest.fn() };
    put(null, '{ not json');
    await expect(ctl.manifest('stable', '1.2.0', res as never)).rejects.toBeInstanceOf(
      ManifestBusyException
    );
    expect(res.setHeader).toHaveBeenCalledWith('Retry-After', '5');

    put(signed);
    writeFileSync(path.join(rel(), 'bundle-1.2.0.zip'), 'zip!');
    const f = await ctl.bundle('stable', '1.2.0', 'bundle-1.2.0.zip');
    expect(f.getHeaders().disposition).toBe('attachment; filename="bundle-1.2.0.zip"');
    for await (const _c of f.getStream()) void _c; // drain so the file is closed before cleanup
    const headers = Reflect.getMetadata('__headers__', GatewayUpdatesController.prototype.bundle);
    expect(headers).toEqual([{ name: 'Cache-Control', value: 'no-store' }]);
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

  it('bundlePath: a symlink to a file outside the release folder is not served', async () => {
    put(signed);
    const outside = path.join(dir, 'secret.txt');
    writeFileSync(outside, 'zip!');
    try {
      symlinkSync(outside, path.join(rel(), 'bundle-1.2.0.zip'));
    } catch (err) {
      // Windows without Developer Mode refuses file symlinks; the check is exercised on Linux CI.
      if ((err as NodeJS.ErrnoException).code === 'EPERM') return;
      throw err;
    }
    await expect(svc.bundlePath('stable', '1.2.0', 'bundle-1.2.0.zip')).rejects.toBeInstanceOf(
      NotFoundException
    );
  });

  it('bundlePath: refuses a file whose real path is outside the release folder (no symlink privilege needed)', async () => {
    put(signed);
    writeFileSync(path.join(rel(), 'bundle-1.2.0.zip'), 'zip!');
    const outside = path.join(dir, 'secret.txt');
    writeFileSync(outside, 'zip!');
    const real = fsp.realpath.bind(fsp);
    const spy = jest
      .spyOn(fsp, 'realpath')
      .mockImplementation(
        async (p) => (String(p).endsWith('bundle-1.2.0.zip') ? outside : real(p)) as never
      );
    try {
      await expect(svc.bundlePath('stable', '1.2.0', 'bundle-1.2.0.zip')).rejects.toBeInstanceOf(
        NotFoundException
      );
    } finally {
      spy.mockRestore();
    }
  });

  it('openBundle: streams exactly the bytes bundlePath announced', async () => {
    put(signed);
    writeFileSync(path.join(rel(), 'bundle-1.2.0.zip'), 'zip!');
    const { stream, bytes } = await svc.openBundle('stable', '1.2.0', 'bundle-1.2.0.zip');
    let got = '';
    for await (const c of stream) got += c;
    expect(bytes).toBe(4);
    expect(got).toBe('zip!');
  });

  it('bundlePath refuses traversal and any file the manifest does not name', async () => {
    put(signed);
    writeFileSync(path.join(rel(), 'bundle-1.2.0.zip'), 'zip!');
    writeFileSync(path.join(rel(), 'other.zip'), 'x');
    await expect(svc.bundlePath('stable', '1.2.0', '../manifest.json')).rejects.toBeInstanceOf(
      NotFoundException
    );
    await expect(svc.bundlePath('stable', '1.2.0', '..%2Fx.zip')).rejects.toBeInstanceOf(
      NotFoundException
    );
    await expect(svc.bundlePath('stable', '1.2.0', 'other.zip')).rejects.toBeInstanceOf(
      NotFoundException
    );
    expect((await svc.bundlePath('stable', '1.2.0', 'bundle-1.2.0.zip')).bytes).toBe(4);
  });
});
