import { SSMClient, GetParameterCommand, GetParametersCommand } from '@aws-sdk/client-ssm';
import type { SecretsProvider } from './secrets-provider.interface.js';

// ─── SsmSecretsProvider ───────────────────────────────────────────────────────
// ADR-0022: real AWS SSM Parameter Store implementation, matching exactly the
// naming convention `infrastructure/iac/Terraform/modules/secrets/main.tf`
// already provisions: `/${project}/${environment}/${KEY}`, SecureString type.
// No new naming convention is invented here.
//
// GetParameter(s) is called with WithDecryption: true — without it, a
// SecureString parameter returns its encrypted ciphertext, not the plaintext
// secret, and callers would silently receive garbage instead of a value
// (the "never fake success" failure mode this codebase treats as load-bearing).
export interface SsmSecretsProviderOptions {
  /** Terraform's `var.project` — first path segment. */
  project: string;
  /** Terraform's `var.environment` — second path segment. */
  environment: string;
  /** Pre-constructed client, mainly for tests. Defaults to a new SSMClient(). */
  client?: SSMClient;
}

export class SsmSecretsProvider implements SecretsProvider {
  private readonly client: SSMClient;
  private readonly project: string;
  private readonly environment: string;

  constructor(options: SsmSecretsProviderOptions) {
    this.project = options.project;
    this.environment = options.environment;
    this.client = options.client ?? new SSMClient({});
  }

  private path(key: string): string {
    return `/${this.project}/${this.environment}/${key}`;
  }

  private keyFromPath(name: string): string {
    // path is /{project}/{environment}/{KEY} — KEY may itself contain no
    // further slashes per the Terraform module, so the last segment is safe.
    const segments = name.split('/');
    return segments[segments.length - 1];
  }

  async get(key: string): Promise<string | undefined> {
    try {
      const result = await this.client.send(
        new GetParameterCommand({
          Name: this.path(key),
          WithDecryption: true,
        })
      );
      return result.Parameter?.Value;
    } catch (error) {
      // ParameterNotFound is an expected, normal outcome for an optional
      // secret — treat it the same as EnvSecretsProvider treats an unset
      // env var: undefined, not a thrown error. Any other failure (IAM
      // denial, network, throttling) is a real problem and must propagate —
      // swallowing it here would be the exact "fake success" this codebase's
      // conventions forbid.
      if (isParameterNotFound(error)) {
        return undefined;
      }
      throw error;
    }
  }

  async getMany(keys: string[]): Promise<Record<string, string | undefined>> {
    if (keys.length === 0) {
      return {};
    }

    const result: Record<string, string | undefined> = {};
    for (const key of keys) {
      result[key] = undefined;
    }

    // GetParameters (plural) accepts at most 10 names per call.
    const chunks = chunk(keys, 10);
    for (const chunkKeys of chunks) {
      const response = await this.client.send(
        new GetParametersCommand({
          Names: chunkKeys.map((key) => this.path(key)),
          WithDecryption: true,
        })
      );

      for (const parameter of response.Parameters ?? []) {
        if (!parameter.Name || parameter.Value === undefined) continue;
        result[this.keyFromPath(parameter.Name)] = parameter.Value;
      }
      // response.InvalidParameters lists names that don't exist — those stay
      // undefined in `result`, same "missing is normal, not an error" rule
      // as get() above.
    }

    return result;
  }
}

function isParameterNotFound(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    (error as { name?: unknown }).name === 'ParameterNotFound'
  );
}

function chunk<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}
