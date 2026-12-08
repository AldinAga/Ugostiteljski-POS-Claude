import { Injectable, InternalServerErrorException, NotFoundException } from '@nestjs/common';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';

const CHANNELS = ['internal', 'pilot', 'stable'] as const;
// Version and file name come from the URL and end up in a filesystem path: whitelist, no separators, no "..".
const SAFE_VERSION = /^[0-9][0-9A-Za-z.+-]*$/;
const SAFE_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.zip$/;

export const isSafeVersion = (v: unknown): v is string =>
  typeof v === 'string' && SAFE_VERSION.test(v) && !v.includes('..');
export const isSafeBundleFile = (f: unknown): f is string =>
  typeof f === 'string' && SAFE_FILE.test(f) && !f.includes('..');

/**
 * The manifest as the gateway's update-manifest.ts defines it, plus optional release-step
 * fields (bundleBytes, nodeAbi). The release step signs it; we serve it verbatim and never
 * touch a field, because every field is inside the signed payload.
 */
interface Manifest {
  version: string;
  channel: string;
  bundleUrl: string;
  bundleSha256: string;
  publishedAt: string;
  keyId: string;
  signature: string;
  nodeAbi?: string;
  bundleBytes?: number;
  [k: string]: unknown;
}

@Injectable()
export class GatewayUpdatesService {
  private dir(channel: string, version: string): string {
    const root = process.env.UPDATES_DIR?.trim();
    if (!root) {
      throw new NotFoundException('Isporuka update-a nije podešena (UPDATES_DIR nije postavljen).');
    }
    if (!(CHANNELS as readonly string[]).includes(channel) || !isSafeVersion(version)) {
      throw new NotFoundException('Nepoznat kanal ili neispravna verzija.');
    }
    return path.resolve(root, channel, 'site-gateway', version);
  }

  private async loadManifest(channel: string, version: string): Promise<Manifest> {
    const file = path.join(this.dir(channel, version), 'manifest.json');
    let raw: string;
    try {
      raw = await fs.readFile(file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new NotFoundException(`Verzija ${version} (${channel}) nije objavljena: manifest.json ne postoji.`);
      }
      throw new InternalServerErrorException(`Manifest se ne može pročitati: ${String(err)}`);
    }
    let m: Partial<Manifest>;
    try {
      m = JSON.parse(raw);
    } catch {
      throw new InternalServerErrorException('manifest.json nije ispravan JSON.');
    }
    const strs = ['version', 'channel', 'bundleUrl', 'bundleSha256', 'publishedAt'] as const;
    if (!m || typeof m !== 'object' || strs.some((k) => typeof m[k] !== 'string')) {
      throw new InternalServerErrorException('manifest.json nema obavezna polja.');
    }
    if (m.version !== version || m.channel !== channel) {
      throw new InternalServerErrorException('manifest.json ne odgovara putanji (verzija ili kanal).');
    }
    if (typeof m.signature !== 'string' || !m.signature || typeof m.keyId !== 'string' || !m.keyId) {
      throw new NotFoundException('Manifest nije potpisan; ne objavljuje se (gateway bi ga odbio).');
    }
    return m as Manifest;
  }

  async manifest(channel: string, version: string, nodeAbi?: string): Promise<Manifest> {
    const m = await this.loadManifest(channel, version);
    if (nodeAbi && m.nodeAbi && nodeAbi !== m.nodeAbi) {
      throw new NotFoundException(`Paket je za nodeAbi ${m.nodeAbi}, gateway traži ${nodeAbi}.`);
    }
    return m;
  }

  /** Only the bundle the signed manifest's bundleUrl names can be fetched. */
  async bundlePath(channel: string, version: string, file: string): Promise<{ path: string; bytes: number }> {
    if (!isSafeBundleFile(file)) throw new NotFoundException('Paket ne postoji.');
    const m = await this.loadManifest(channel, version);
    let named: string;
    try {
      named = path.posix.basename(new URL(m.bundleUrl, 'http://x').pathname);
    } catch {
      throw new InternalServerErrorException('manifest.json: neispravan bundleUrl.');
    }
    if (named !== file) throw new NotFoundException('Paket ne postoji.');
    const full = path.join(this.dir(channel, version), file);
    try {
      return { path: full, bytes: (await fs.stat(full)).size };
    } catch {
      throw new NotFoundException('Paket je u manifestu, ali fajl ne postoji na serveru.');
    }
  }
}
