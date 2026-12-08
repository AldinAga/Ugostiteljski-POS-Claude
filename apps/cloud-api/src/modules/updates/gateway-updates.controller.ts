import { Controller, Get, Header, Param, Query, Res, StreamableFile } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { createReadStream } from 'node:fs';
import { SkipTenancy } from '../../common/guards';
import { SkipAuth } from '../../common/guards/jwt-auth.decorator';
import { GatewayUpdatesService, ManifestBusyException } from './gateway-updates.service';

/**
 * Public on purpose: the gateway fetches its manifest with a plain GET derived from the
 * update-channel endpoint's origin (update-worker.ts), and the files are one build artifact shared
 * by every installation, no tenant rows. Trust comes from the manifest signature the gateway checks.
 * Paths match update-worker.ts: /updates/{channel}/site-gateway/{version}/manifest.json
 */
@ApiTags('updates')
@Controller('updates/:channel/site-gateway/:version')
@SkipTenancy()
@SkipAuth()
export class GatewayUpdatesController {
  constructor(private readonly updates: GatewayUpdatesService) {}

  @Get('manifest.json')
  @ApiOperation({ summary: 'Signed gateway update manifest (404 with a reason when not served)' })
  @Header('Cache-Control', 'no-store')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  async manifest(
    @Param('channel') channel: string,
    @Param('version') version: string,
    @Res({ passthrough: true }) res: Response,
    @Query('nodeAbi') nodeAbi?: string
  ) {
    try {
      return await this.updates.manifest(channel, version, nodeAbi);
    } catch (err) {
      if (err instanceof ManifestBusyException) res.setHeader('Retry-After', '5');
      throw err;
    }
  }

  @Get(':file')
  @ApiOperation({ summary: 'Download the bundle named by the signed manifest' })
  // no-store: a release may be re-run under the same version, and the manifest's sha256 is the real integrity check.
  @Header('Cache-Control', 'no-store')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async bundle(
    @Param('channel') channel: string,
    @Param('version') version: string,
    @Param('file') file: string
  ) {
    const { path, bytes } = await this.updates.bundlePath(channel, version, file);
    return new StreamableFile(createReadStream(path), {
      type: 'application/zip',
      length: bytes,
      disposition: 'attachment; filename="' + file + '"',
    });
  }
}
