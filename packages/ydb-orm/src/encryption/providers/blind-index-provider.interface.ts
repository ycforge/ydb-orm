import type { YdbBlindIndexProvider } from '../ydb-encryption-provider.interface.js';

/**
 * Blind-index provider for the new modes (spec §6.4, contract A.7).
 *
 * The existing hash contract is extended with a stable `providerId`. The ORM
 * owns tenant domain separation; the provider owns the deterministic hash/MAC
 * algorithm.
 */
export interface YdbEnvelopeBlindIndexProvider extends YdbBlindIndexProvider {
  readonly providerId: string;
}
