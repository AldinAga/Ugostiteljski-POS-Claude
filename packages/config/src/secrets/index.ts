// ADR-0022: Runtime Secrets Manager — public exports for this abstraction.
export type { SecretsProvider } from './secrets-provider.interface.js';
export { SecretString } from './secret-string.js';
export { EnvSecretsProvider } from './env-secrets-provider.js';
export { SsmSecretsProvider } from './ssm-secrets-provider.js';
export type { SsmSecretsProviderOptions } from './ssm-secrets-provider.js';
export {
  createSecretsProvider,
  resolveSecretsProviderKind,
} from './secrets-provider.factory.js';
export type {
  SecretsProviderKind,
  SecretsProviderFactoryOptions,
} from './secrets-provider.factory.js';
