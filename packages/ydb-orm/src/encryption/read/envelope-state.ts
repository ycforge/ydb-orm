import type { YdbEnvelopeV1 } from '../envelope/types.js';

/**
 * Immutable original envelope/binding state of one hydrated row instance
 * (plan AD-4 / contract G.2).
 *
 * Stored in a module-private WeakMap: never enumerable, never serialized by
 * `toJSON()`, never shared between instances. Captured by `instantiate()` from
 * the raw database row; WS3 uses it for binding-aware saves/decryption.
 */
export interface StoredEnvelopeState {
  scheme: string | null;
  envelopeBytes: Uint8Array | null;
  envelope: YdbEnvelopeV1 | null;
  entityPkValue: string;
  tenantPkValue?: string;
  tenantValues?: Record<string, unknown>;
}

const storedStates = new WeakMap<object, StoredEnvelopeState>();

/** Captures the raw envelope state of a hydrated instance. */
export function setStoredEnvelopeState(
  instance: object,
  state: StoredEnvelopeState,
): void {
  storedStates.set(instance, state);
}

/** Returns the captured state, if the instance came from an envelope row. */
export function getStoredEnvelopeState(
  instance: object,
): StoredEnvelopeState | undefined {
  return storedStates.get(instance);
}

/** Clears the captured state (used after a successful write in WS3). */
export function clearStoredEnvelopeState(instance: object): void {
  storedStates.delete(instance);
}
