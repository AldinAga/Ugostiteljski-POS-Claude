import type { SecretsProvider } from './secrets-provider.interface.js';
import { EnvSecretsProvider } from './env-secrets-provider.js';
import { SsmSecretsProvider } from './ssm-secrets-provider.js';

// ─── SecretsProvider factory ──────────────────────────────────────────────────
// ADR-0022: picks the backend from SECRETS_PROVIDER, defaulting to 'env' so
// nothing breaks for existing local/CI setups (this machine's own "no live
// AWS access" constraint included).
export type SecretsProviderKind = 'ssm' | 'env';

export interface SecretsProviderFactoryOptions {
  /** Defaults to process.env.SECRETS_PROVIDER. */
  kind?: string | undefined;
  /**
   * Required when kind resolves to 'ssm' — the same {project, environment}
   * pair the Terraform module was applied with, since the SSM path is
   * /{project}/{environment}/{KEY}.
   */
  ssm?: {
    project: string;
    environment: string;
  };
  /** Env source for EnvSecretsProvider; defaults to process.env. */
  env?: Record<string, string | undefined>;
}

export function resolveSecretsProviderKind(
  kind: string | undefined = process.env.SECRETS_PROVIDER
): SecretsProviderKind {
  if (kind === 'ssm') return 'ssm';
  // Anything else — unset, 'env', or an unrecognized value — falls back to
  // 'env'. Failing open to the always-available default (rather than
  // throwing on a typo) matches the ADR's "defaulting to env so nothing
  // breaks" intent; SSM must be opted into explicitly and correctly.
  return 'env';
}

export function createSecretsProvider(options: SecretsProviderFactoryOptions = {}): SecretsProvider {
  const kind = resolveSecretsProviderKind(options.kind);

  if (kind === 'ssm') {
    if (!options.ssm?.project || !options.ssm?.environment) {
      throw new Error(
        "SECRETS_PROVIDER=ssm requires { project, environment } to build the SSM parameter path (/{project}/{environment}/{KEY}) — pass secretsProviderFactory({ ssm: { project, environment } })."
      );
    }
    return new SsmSecretsProvider({
      project: options.ssm.project,
      environment: options.ssm.environment,
    });
  }

  return new EnvSecretsProvider(options.env ?? process.env);
}
