import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  S3Client,
  PutObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { mkdir, writeFile, unlink } from 'fs/promises';
import { dirname, join, normalize, sep } from 'path';
import { resolveUploadsDir } from './uploads-dir';

export interface ObjectStorageConfig {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle: boolean;
}

export interface UploadObjectResult {
  key: string;
  bucket: string;
  /**
   * Best-effort public/endpoint-relative URL. Callers that need a
   * time-limited, authenticated URL should use getSignedDownloadUrl()
   * instead — most S3-compatible buckets are private by default and this
   * URL will 403 unless the bucket/object is public.
   */
  url: string;
}

/**
 * Thin wrapper around the AWS SDK v3 S3 client, targeting any
 * S3-compatible object storage provider (AWS S3, MinIO, Backblaze B2,
 * DigitalOcean Spaces, Cloudflare R2, ...) per the provider-neutral
 * requirement in docs/architecture/deployment-topology.md §2.1.
 *
 * When OBJECT_STORAGE_* is unset, this falls back to a REAL local-disk
 * implementation (writes under UPLOADS_DIR, served back via
 * NestExpressApplication.useStaticAssets in main.ts) rather than the
 * 503-always-unconfigured stance this class used to take. That older
 * stance was correct for something genuinely optional like FCM push,
 * but product/category photos are a feature every tenant expects to
 * work out of the box, including on this machine where there is no
 * Docker/MinIO to run S3 against (see repo CLAUDE.md) — a single-node
 * deployment with a persistent disk is a legitimate permanent
 * configuration, not just a dev stopgap. This is still "never fake
 * success": local-disk mode really writes the file and really serves
 * it back, it is not a mock. Set OBJECT_STORAGE_* to move to S3 for a
 * multi-instance deployment (the local disk is not shared across
 * replicas).
 */
@Injectable()
export class ObjectStorageService {
  private readonly logger = new Logger(ObjectStorageService.name);
  private readonly client: S3Client | null;
  private readonly storageConfig: ObjectStorageConfig | undefined;
  private readonly localUploadsDir: string;
  private readonly localPublicBaseUrl: string;

  constructor(private readonly configService: ConfigService) {
    this.storageConfig = this.configService.get<ObjectStorageConfig>('objectStorage');
    // Shared with main.ts's static /uploads/ route, so a fallback chosen at boot is
    // where files are both written and served from.
    const uploads = resolveUploadsDir();
    this.localUploadsDir = uploads.dir;
    this.localPublicBaseUrl = this.configService.get<string>('publicBaseUrl') || '';

    if (this.storageConfig) {
      this.client = new S3Client({
        endpoint: this.storageConfig.endpoint,
        region: this.storageConfig.region,
        forcePathStyle: this.storageConfig.forcePathStyle,
        credentials: {
          accessKeyId: this.storageConfig.accessKeyId,
          secretAccessKey: this.storageConfig.secretAccessKey,
        },
      });
    } else {
      this.client = null;
      this.logger.log(
        'Object storage (OBJECT_STORAGE_* env vars) is not configured — falling back to ' +
          `local-disk storage under ${this.localUploadsDir}. Fine for a single-instance ` +
          'deployment; set OBJECT_STORAGE_* for multi-instance/production.'
      );
    }
  }

  /** True when using a real S3-compatible backend; false in local-disk mode (still functional). */
  isConfigured(): boolean {
    return this.client !== null && this.storageConfig !== undefined;
  }

  /** Rejects any key that would escape localUploadsDir via '..' or an absolute path segment. */
  private resolveLocalPath(key: string): string {
    const resolved = normalize(join(this.localUploadsDir, key));
    if (
      !resolved.startsWith(normalize(this.localUploadsDir) + sep) &&
      resolved !== normalize(this.localUploadsDir)
    ) {
      throw new ServiceUnavailableException('Invalid object key');
    }
    return resolved;
  }

  async uploadObject(
    key: string,
    buffer: Buffer,
    contentType: string
  ): Promise<UploadObjectResult> {
    if (!this.client || !this.storageConfig) {
      const path = this.resolveLocalPath(key);
      try {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, buffer);
      } catch (err: any) {
        // A raw fs error became a bare "Internal server error" in admin-web, which is how an
        // unwritable uploads dir in the Docker image (non-root user, root-owned /app) went
        // undiagnosed. Name the directory and the cause; the operator can act on that.
        this.logger.error(
          `Local upload write failed for ${path}: ${err?.code ?? ''} ${err?.message ?? err}`
        );
        throw new ServiceUnavailableException(
          `Slika nije sačuvana: server ne može da upiše u ${this.localUploadsDir} (${err?.code ?? 'greška diska'}). ` +
            'Proverite prava pristupa ili podesite OBJECT_STORAGE_*.'
        );
      }
      return {
        key,
        bucket: 'local',
        url: `${this.localPublicBaseUrl.replace(/\/+$/, '')}/uploads/${key}`,
      };
    }

    await this.client.send(
      new PutObjectCommand({
        Bucket: this.storageConfig.bucket,
        Key: key,
        Body: buffer,
        ContentType: contentType,
      })
    );

    return {
      key,
      bucket: this.storageConfig.bucket,
      url: `${this.storageConfig.endpoint.replace(/\/+$/, '')}/${this.storageConfig.bucket}/${key}`,
    };
  }

  /** Local-disk mode serves a plain static URL, so there is no time-limited variant — same URL is returned. */
  async getSignedDownloadUrl(key: string, expiresInSeconds = 3600): Promise<string> {
    if (!this.client || !this.storageConfig) {
      return `${this.localPublicBaseUrl.replace(/\/+$/, '')}/uploads/${key}`;
    }

    const command = new GetObjectCommand({
      Bucket: this.storageConfig.bucket,
      Key: key,
    });

    return getSignedUrl(this.client, command, { expiresIn: expiresInSeconds });
  }

  async deleteObject(key: string): Promise<void> {
    if (!this.client || !this.storageConfig) {
      const path = this.resolveLocalPath(key);
      await unlink(path).catch((err) => {
        if (err?.code !== 'ENOENT') throw err;
      });
      return;
    }

    await this.client.send(
      new DeleteObjectCommand({
        Bucket: this.storageConfig.bucket,
        Key: key,
      })
    );
  }
}
