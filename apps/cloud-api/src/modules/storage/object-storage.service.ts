import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  S3Client,
  PutObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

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
 * Object storage is an OPTIONAL external dependency (see
 * config.schema.ts `objectStorage`, mirroring the `redis.enabled`
 * pattern) — cloud-api must still boot without it configured. Every
 * public method here therefore checks isConfigured() first and throws a
 * clear 503 rather than letting the SDK fail with a confusing error, or
 * (worse) crashing the process at boot/DI-resolution time.
 */
@Injectable()
export class ObjectStorageService {
  private readonly logger = new Logger(ObjectStorageService.name);
  private readonly client: S3Client | null;
  private readonly storageConfig: ObjectStorageConfig | undefined;

  constructor(private readonly configService: ConfigService) {
    this.storageConfig = this.configService.get<ObjectStorageConfig>('objectStorage');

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
      this.logger.warn(
        'Object storage is not configured (OBJECT_STORAGE_* env vars unset) — ' +
          'ObjectStorageService will reject calls with 503 until configured.'
      );
    }
  }

  /** Whether object storage is configured and usable. */
  isConfigured(): boolean {
    return this.client !== null && this.storageConfig !== undefined;
  }

  private assertConfigured(): { client: S3Client; config: ObjectStorageConfig } {
    if (!this.client || !this.storageConfig) {
      throw new ServiceUnavailableException(
        'Object storage is not configured. Set OBJECT_STORAGE_ENDPOINT, ' +
          'OBJECT_STORAGE_REGION, OBJECT_STORAGE_BUCKET, ' +
          'OBJECT_STORAGE_ACCESS_KEY_ID and OBJECT_STORAGE_SECRET_ACCESS_KEY.'
      );
    }
    return { client: this.client, config: this.storageConfig };
  }

  async uploadObject(
    key: string,
    buffer: Buffer,
    contentType: string
  ): Promise<UploadObjectResult> {
    const { client, config } = this.assertConfigured();

    await client.send(
      new PutObjectCommand({
        Bucket: config.bucket,
        Key: key,
        Body: buffer,
        ContentType: contentType,
      })
    );

    return {
      key,
      bucket: config.bucket,
      url: `${config.endpoint.replace(/\/+$/, '')}/${config.bucket}/${key}`,
    };
  }

  async getSignedDownloadUrl(key: string, expiresInSeconds = 3600): Promise<string> {
    const { client, config } = this.assertConfigured();

    const command = new GetObjectCommand({
      Bucket: config.bucket,
      Key: key,
    });

    return getSignedUrl(client, command, { expiresIn: expiresInSeconds });
  }

  async deleteObject(key: string): Promise<void> {
    const { client, config } = this.assertConfigured();

    await client.send(
      new DeleteObjectCommand({
        Bucket: config.bucket,
        Key: key,
      })
    );
  }
}
