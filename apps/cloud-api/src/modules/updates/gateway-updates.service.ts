import {
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';

// A real manifest is a couple of KiB; the cap keeps a stray or hostile file out of memory.
export const MAX_MANIFEST_BYTES = 64 * 1024;
/** manifest.json is unparseable: most likely a release is writing it right now, so the client should retry. */
export class ManifestBusyException extends ServiceUnavailableException {}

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
export interface Manifest {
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
  private readonly log = new Logger(GatewayUpdatesService.name);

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
      const st = await fs.stat(file);
      if (st.size > MAX_MANIFEST_BYTES) {
        this.log.error(`manifest ${file} je prevelik (${st.size} B)`);
        throw new InternalServerErrorException('manifest.json je prevelik.');
      }
      raw = await fs.readFile(file, 'utf8');
    } catch (err) {
      if (err instanceof InternalServerErrorException) throw err;
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new NotFoundException(
          `Verzija ${version} (${channel}) nije objavljena: manifest.json ne postoji.`
        );
      }
      // The raw error carries the absolute server path: log it, never send it.
      this.log.error(`čitanje ${file} nije uspelo: ${String(err)}`);
      throw new InternalServerErrorException('Manifest se ne može pročitati.');
    }
    let m: Partial<Manifest>;
    try {
      m = JSON.parse(raw);
    } catch {
      throw new ManifestBusyException(
        'manifest.json trenutno nije čitljiv (moguće da se objavljuje); pokušajte ponovo.'
      );
    }
    const strs = ['version', 'channel', 'bundleUrl', 'bundleSha256', 'publishedAt'] as const;
    if (!m || typeof m !== 'object' || strs.some((k) => typeof m[k] !== 'string')) {
      throw new InternalServerErrorException('manifest.json nema obavezna polja.');
    }
    if (m.version !== version || m.channel !== channel) {
      throw new InternalServerErrorException(
        'manifest.json ne odgovara putanji (verzija ili kanal).'
      );
    }
    if (
      typeof m.signature !== 'string' ||
      !m.signature ||
      typeof m.keyId !== 'string' ||
      !m.keyId
    ) {
      throw new NotFoundException(
        'Manifest nije potpisan; ne objavljuje se (gateway bi ga odbio).'
      );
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
  async bundlePath(
    channel: string,
    version: string,
    file: string
  ): Promise<{ path: string; bytes: number }> {
    if (!isSafeBundleFile(file)) throw new NotFoundException('Paket ne postoji.');
    const m = await this.loadManifest(channel, version);
    let named: string;
    try {
      named = path.posix.basename(new URL(m.bundleUrl, 'http://x').pathname);
    } catch {
      throw new InternalServerErrorException('manifest.json: neispravan bundleUrl.');
    }
    if (named !== file) throw new NotFoundException('Paket ne postoji.');
    const releaseDir = this.dir(channel, version);
    let full = path.join(releaseDir, file);
    let st;
    try {
      // stat/readFile follow symlinks: resolve both and require the file to still live in the
      // release directory, so a link planted next to the bundle cannot serve an outside file.
      const realDir = await fs.realpath(releaseDir);
      full = await fs.realpath(full);
      if (path.dirname(full) !== realDir) {
        this.log.error(`${file} u ${releaseDir} pokazuje van release foldera (${full})`);
        throw new NotFoundException('Paket je u manifestu, ali fajl ne postoji na serveru.');
      }
      st = await fs.stat(full);
    } catch (err) {
      if (err instanceof NotFoundException) throw err;
      throw new NotFoundException('Paket je u manifestu, ali fajl ne postoji na serveru.');
    }
    if (!st.isFile())
      throw new NotFoundException('Paket je u manifestu, ali fajl ne postoji na serveru.');
    if (typeof m.bundleBytes === 'number' && m.bundleBytes !== st.size) {
      this.log.error(`${full}: ${st.size} B na disku, manifest kaže ${m.bundleBytes} B`);
      throw new InternalServerErrorException('Veličina paketa ne odgovara manifestu.');
    }
    return { path: full, bytes: st.size };
  }

  /**
   * Opens the bundle before any response header is sent, so a file that vanished or was swapped
   * since bundlePath() becomes an honest 404/500 instead of a stream error mid-download.
   */
  async openBundle(channel: string, version: string, file: string) {
    const { path: full, bytes } = await this.bundlePath(channel, version, file);
    let handle;
    try {
      handle = await fs.open(full, 'r');
    } catch {
      throw new NotFoundException('Paket je u manifestu, ali fajl ne postoji na serveru.');
    }
    const st = await handle.stat();
    if (st.size !== bytes) {
      await handle.close();
      this.log.error(`${full}: veličina se promenila tokom zahteva (${bytes} -> ${st.size} B)`);
      throw new InternalServerErrorException('Paket se menja na serveru; pokušajte ponovo.');
    }
    return { stream: handle.createReadStream(), bytes };
  }
}
