import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SsmSecretsProvider } from './ssm-secrets-provider.js';

// Mock the AWS SDK client entirely — this test must never hit a real AWS
// account (there is no AWS access in this environment; see CLAUDE.md /
// ADR-0022's Mitigations table).
const send = vi.fn();

vi.mock('@aws-sdk/client-ssm', () => {
  class GetParameterCommand {
    input: unknown;
    constructor(input: unknown) {
      this.input = input;
    }
  }
  class GetParametersCommand {
    input: unknown;
    constructor(input: unknown) {
      this.input = input;
    }
  }
  class SSMClient {
    send(command: unknown) {
      return send(command);
    }
  }
  return { SSMClient, GetParameterCommand, GetParametersCommand };
});

describe('SsmSecretsProvider', () => {
  beforeEach(() => {
    send.mockReset();
  });

  function makeProvider() {
    // Constructed with a fake client so the real SSMClient({}) constructor
    // (which would try to resolve AWS credentials/region) is never invoked.
    return new SsmSecretsProvider({
      project: 'pos-system',
      environment: 'staging',
      client: { send } as unknown as import('@aws-sdk/client-ssm').SSMClient,
    });
  }

  it('get() builds the /{project}/{environment}/{KEY} path with WithDecryption: true', async () => {
    send.mockResolvedValueOnce({ Parameter: { Value: 'db-secret-value' } });

    const provider = makeProvider();
    const value = await provider.get('DATABASE_URL');

    expect(value).toBe('db-secret-value');
    const command = send.mock.calls[0][0];
    expect(command.input).toEqual({
      Name: '/pos-system/staging/DATABASE_URL',
      WithDecryption: true,
    });
  });

  it('get() returns undefined (not an error) when the parameter does not exist', async () => {
    const notFound = Object.assign(new Error('not found'), { name: 'ParameterNotFound' });
    send.mockRejectedValueOnce(notFound);

    const provider = makeProvider();
    await expect(provider.get('MISSING_SECRET')).resolves.toBeUndefined();
  });

  it('get() propagates a real failure (e.g. access denied) instead of swallowing it', async () => {
    const denied = Object.assign(new Error('denied'), { name: 'AccessDeniedException' });
    send.mockRejectedValueOnce(denied);

    const provider = makeProvider();
    await expect(provider.get('DATABASE_URL')).rejects.toThrow('denied');
  });

  it('getMany() batches via GetParametersCommand and maps values back by key', async () => {
    send.mockResolvedValueOnce({
      Parameters: [
        { Name: '/pos-system/staging/JWT_SECRET', Value: 'jwt-value' },
        { Name: '/pos-system/staging/CSRF_SECRET', Value: 'csrf-value' },
      ],
      InvalidParameters: ['/pos-system/staging/MISSING'],
    });

    const provider = makeProvider();
    const result = await provider.getMany(['JWT_SECRET', 'CSRF_SECRET', 'MISSING']);

    expect(result).toEqual({
      JWT_SECRET: 'jwt-value',
      CSRF_SECRET: 'csrf-value',
      MISSING: undefined,
    });
    const command = send.mock.calls[0][0];
    expect(command.input.WithDecryption).toBe(true);
    expect(command.input.Names).toEqual([
      '/pos-system/staging/JWT_SECRET',
      '/pos-system/staging/CSRF_SECRET',
      '/pos-system/staging/MISSING',
    ]);
  });

  it('getMany() chunks requests over 10 keys into multiple GetParameters calls', async () => {
    send.mockResolvedValue({ Parameters: [] });

    const provider = makeProvider();
    const keys = Array.from({ length: 15 }, (_, i) => `KEY_${i}`);
    await provider.getMany(keys);

    expect(send).toHaveBeenCalledTimes(2);
  });

  it('getMany() returns an empty object for an empty key list without calling the client', async () => {
    const provider = makeProvider();
    const result = await provider.getMany([]);

    expect(result).toEqual({});
    expect(send).not.toHaveBeenCalled();
  });
});
