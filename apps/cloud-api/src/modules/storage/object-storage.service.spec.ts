import { ServiceUnavailableException } from '@nestjs/common';
import { ObjectStorageService } from './object-storage.service';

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

  describe('when object storage is not configured', () => {
    let service: ObjectStorageService;

    beforeEach(() => {
      service = new ObjectStorageService(makeConfigService(undefined));
    });

    it('reports isConfigured() as false', () => {
      expect(service.isConfigured()).toBe(false);
    });

    it('uploadObject() throws ServiceUnavailableException rather than crashing', async () => {
      await expect(
        service.uploadObject('k', Buffer.from('x'), 'text/plain')
      ).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(sendMock).not.toHaveBeenCalled();
    });

    it('getSignedDownloadUrl() throws ServiceUnavailableException', async () => {
      await expect(service.getSignedDownloadUrl('k')).rejects.toBeInstanceOf(
        ServiceUnavailableException
      );
    });

    it('deleteObject() throws ServiceUnavailableException', async () => {
      await expect(service.deleteObject('k')).rejects.toBeInstanceOf(ServiceUnavailableException);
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
