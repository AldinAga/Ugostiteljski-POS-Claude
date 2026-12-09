import { ServiceUnavailableException } from '@nestjs/common';
import { ObjectStorageService } from './object-storage.service';
import { resetUploadsDirForTests, resolveUploadsDir } from './uploads-dir';
import { mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

// Hand-rolled S3Client mock (matches this repo's existing convention of
// mocking the injected `db`/client object directly in service specs, e.g.
// central-tenant.service.spec.ts) rather than pulling in aws-sdk-client-mock,
// since we only need to assert the Command objects passed to `.send()`.
const sendMock = jest.fn();
jest.mock('@aws-sdk/client-s3', () => {
  const actual = jest.requireActual('@aws-sdk/client-s3');
  return {
    ...actual,
    S3Client: jest.fn().mockImplementation(() => ({
      send: sendMock,
    })),
  };
});

const getSignedUrlMock = jest.fn();
jest.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: (...args: unknown[]) => getSignedUrlMock(...args),
}));

import { PutObjectCommand, DeleteObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';

describe('ObjectStorageService', () => {
  const configuredEnv = {
    endpoint: 'https://s3.example.com',
    region: 'us-east-1',
    bucket: 'test-bucket',
    accessKeyId: 'AKIA_TEST',
    secretAccessKey: 'secret',
    forcePathStyle: true,
  };

  function makeConfigService(objectStorage: unknown) {
    return { get: jest.fn().mockReturnValue(objectStorage) } as any;
  }

  beforeEach(() => {
    sendMock.mockReset();
    getSignedUrlMock.mockReset();
  });

  describe('when object storage is not configured (local-disk fallback)', () => {
    // This tier used to be a hard 503 -- ObjectStorageService's class doc
    // explains why it is now a REAL local-disk implementation instead (a
    // single-instance deployment with a persistent disk is a legitimate
    // permanent configuration, not just a dev stopgap). These specs prove
    // that fallback actually writes/reads/deletes real files, per this
    // repo's "never fake success" convention -- a passing 503 expectation
    // here would now be testing behavior the service no longer has.
    let service: ObjectStorageService;
    let uploadsDir: string;
    let originalUploadsDir: string | undefined;

    beforeEach(async () => {
      originalUploadsDir = process.env.UPLOADS_DIR;
      uploadsDir = await mkdtemp(join(tmpdir(), 'object-storage-spec-'));
      process.env.UPLOADS_DIR = uploadsDir;
      resetUploadsDirForTests();
      service = new ObjectStorageService(makeConfigService(undefined));
    });

    afterEach(async () => {
      if (originalUploadsDir === undefined) delete process.env.UPLOADS_DIR;
      else process.env.UPLOADS_DIR = originalUploadsDir;
      await rm(uploadsDir, { recursive: true, force: true });
    });

    it('reports isConfigured() as false', () => {
      expect(service.isConfigured()).toBe(false);
    });

    it('uploadObject() writes the buffer to disk under UPLOADS_DIR and returns a /uploads/ URL', async () => {
      const result = await service.uploadObject(
        'logos/a.png',
        Buffer.from('binarydata'),
        'image/png'
      );

      expect(result).toEqual({ key: 'logos/a.png', bucket: 'local', url: '/uploads/logos/a.png' });
      expect(await readFile(join(uploadsDir, 'logos', 'a.png'), 'utf8')).toBe('binarydata');
      expect(sendMock).not.toHaveBeenCalled();
    });

    it('uploadObject() turns an unwritable uploads dir into a 503 naming the directory, not a bare 500', async () => {
      // A plain file where the key's parent directory should be makes mkdir fail for any
      // user, root included -- chmod alone would not, since CI and containers often run as root.
      await writeFile(join(uploadsDir, 'logos'), 'not a directory');

      const upload = service.uploadObject('logos/a.png', Buffer.from('x'), 'image/png');

      await expect(upload).rejects.toBeInstanceOf(ServiceUnavailableException);
      await expect(upload).rejects.toThrow(uploadsDir);
    });

    it('falls back to a writable temp dir, and still stores the upload, when UPLOADS_DIR is unwritable', async () => {
      // The Docker image used to run non-root under a root-owned /app, so <cwd>/uploads
      // could not be created and every photo upload 500'd. A file where the directory
      // should be reproduces "cannot create it" for any user, root included.
      const blocked = join(uploadsDir, 'blocked');
      await writeFile(blocked, 'not a directory');
      process.env.UPLOADS_DIR = blocked;
      resetUploadsDirForTests();

      const resolved = resolveUploadsDir();
      expect(resolved.dir).not.toBe(blocked);
      expect(resolved.fallbackReason).toContain(blocked);

      const fallbackService = new ObjectStorageService(makeConfigService(undefined));
      const result = await fallbackService.uploadObject(
        'products/p.webp',
        Buffer.from('webp'),
        'image/webp'
      );
      expect(result.url).toBe('/uploads/products/p.webp');
      expect(await readFile(join(resolved.dir, 'products/p.webp'), 'utf8')).toBe('webp');
      await fallbackService.deleteObject('products/p.webp');
    });

    it('getSignedDownloadUrl() returns the same plain /uploads/ URL every time (no time limit in local mode)', async () => {
      const url = await service.getSignedDownloadUrl('logos/a.png');
      expect(url).toBe('/uploads/logos/a.png');
    });

    it('deleteObject() removes the file from disk', async () => {
      await service.uploadObject('logos/a.png', Buffer.from('x'), 'image/png');

      await service.deleteObject('logos/a.png');

      await expect(readFile(join(uploadsDir, 'logos', 'a.png'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
      expect(sendMock).not.toHaveBeenCalled();
    });

    it('deleteObject() on a key that was never written is a no-op, not an error', async () => {
      await expect(service.deleteObject('never-existed.png')).resolves.toBeUndefined();
    });

    it('rejects a key that attempts path traversal out of UPLOADS_DIR', async () => {
      await expect(
        service.uploadObject('../../etc/passwd', Buffer.from('x'), 'text/plain')
      ).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(sendMock).not.toHaveBeenCalled();
    });
  });

  describe('when object storage is configured', () => {
    let service: ObjectStorageService;

    beforeEach(() => {
      service = new ObjectStorageService(makeConfigService(configuredEnv));
    });

    it('reports isConfigured() as true', () => {
      expect(service.isConfigured()).toBe(true);
    });

    it('uploadObject() sends a PutObjectCommand with the given bucket/key/body/contentType and returns the key/bucket/url', async () => {
      sendMock.mockResolvedValueOnce({});

      const result = await service.uploadObject(
        'logos/a.png',
        Buffer.from('binarydata'),
        'image/png'
      );

      expect(sendMock).toHaveBeenCalledTimes(1);
      const command = sendMock.mock.calls[0][0];
      expect(command).toBeInstanceOf(PutObjectCommand);
      expect(command.input).toMatchObject({
        Bucket: 'test-bucket',
        Key: 'logos/a.png',
        ContentType: 'image/png',
      });
      expect(result).toEqual({
        key: 'logos/a.png',
        bucket: 'test-bucket',
        url: 'https://s3.example.com/test-bucket/logos/a.png',
      });
    });

    it('getSignedDownloadUrl() builds a GetObjectCommand and delegates to the presigner with expiresIn', async () => {
      getSignedUrlMock.mockResolvedValueOnce('https://signed.example.com/logos/a.png?sig=abc');

      const url = await service.getSignedDownloadUrl('logos/a.png', 120);

      expect(url).toBe('https://signed.example.com/logos/a.png?sig=abc');
      expect(getSignedUrlMock).toHaveBeenCalledTimes(1);
      const [, command, options] = getSignedUrlMock.mock.calls[0];
      expect(command).toBeInstanceOf(GetObjectCommand);
      expect(command.input).toMatchObject({ Bucket: 'test-bucket', Key: 'logos/a.png' });
      expect(options).toEqual({ expiresIn: 120 });
    });

    it('getSignedDownloadUrl() defaults expiresIn to 3600 seconds', async () => {
      getSignedUrlMock.mockResolvedValueOnce('https://signed.example.com/x');

      await service.getSignedDownloadUrl('k');

      const [, , options] = getSignedUrlMock.mock.calls[0];
      expect(options).toEqual({ expiresIn: 3600 });
    });

    it('deleteObject() sends a DeleteObjectCommand with the given bucket/key', async () => {
      sendMock.mockResolvedValueOnce({});

      await service.deleteObject('logos/a.png');

      expect(sendMock).toHaveBeenCalledTimes(1);
      const command = sendMock.mock.calls[0][0];
      expect(command).toBeInstanceOf(DeleteObjectCommand);
      expect(command.input).toMatchObject({ Bucket: 'test-bucket', Key: 'logos/a.png' });
    });

    it('propagates SDK errors from uploadObject() rather than swallowing them', async () => {
      sendMock.mockRejectedValueOnce(new Error('network unreachable'));

      await expect(service.uploadObject('k', Buffer.from('x'), 'image/png')).rejects.toThrow(
        'network unreachable'
      );
    });
  });
});
