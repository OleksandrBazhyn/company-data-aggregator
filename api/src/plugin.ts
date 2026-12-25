/** What a plugin of another repository may use: `company-data-aggregator/plugin`. */
export type { CertificateRequest } from './domain/enrich.js';
export type * from './domain/types.js';
export { httpFailure } from './providers/http-failure.js';
export type { PluginContext, ProviderPlugin } from './providers/plugins.js';
export {
  type CompanyDataProvider,
  type DataCategory,
  DEFAULT_PROVIDER_TIMEOUT_MS,
  type FetchOptions,
  type ProviderErrorClass,
  type ProviderFailure,
  type ProviderFailureReason,
  type ProviderResponse,
  type ProviderResult,
  type ProviderRole,
} from './providers/provider.interface.js';
export {
  DEFAULT_LOGIN_TIMEOUT_MS,
  DEFAULT_LOGINS_PER_DAY,
  LOGIN_PAUSE_MS,
  type LoginResult,
  SESSION_EXPIRED,
  SessionManager,
  type SessionOptions,
} from './providers/session-manager.js';
