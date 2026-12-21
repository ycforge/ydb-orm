import type { YdbPrimitive } from '../../core/types.js';
import type { YdbBaseEntity } from '../../entity/base-entity.js';
import { canonicalStoredValue } from '../../core/canonical-value.js';
import { readPhysicalKeyComponents } from '../../relations/relation-identity.js';
import type { ResolvedTenantBinding } from '../config/effective-config.js';
import type { YdbFieldBindingKey } from './binding.js';
import type { YdbEnvelopeFieldKey } from './types.js';

/** Converts an envelope field key into the canonical binding key shape. */
export function fieldBindingKey(key: YdbEnvelopeFieldKey): YdbFieldBindingKey {
  return key.kind === 'tek'
    ? {
        kind: 'tek',
        tekId: key.reference.tekId,
        tekVersion: key.reference.tekVersion,
      }
    : {
        kind: 'eek',
        eekId: key.eekId,
        eekVersion: key.eekVersion,
      };
}

/** Canonical `pk:v1` tuple (contract D.1) from typed stored values. */
export function canonicalPkTuple(
  components: readonly { property: string; type: YdbPrimitive }[],
  stored: readonly unknown[],
): string {
  return JSON.stringify([
    'pk:v1',
    components.map((component, index) => [
      component.property,
      component.type,
      canonicalStoredValue(component.type, stored[index]),
    ]),
  ]);
}

/** Complete physical entity PK tuple of a raw row/instance, if complete. */
export function entityPkTuple(
  entityClass: typeof YdbBaseEntity,
  source: Record<string, unknown>,
): string | undefined {
  const components = readPhysicalKeyComponents(entityClass, source);
  if (
    components.length === 0 ||
    components.some(
      (component) =>
        !component.present ||
        component.value === undefined ||
        component.value === null,
    )
  ) {
    return undefined;
  }
  return canonicalPkTuple(
    components.map((component) => ({
      property: component.field,
      type: component.type,
    })),
    components.map((component) => component.stored),
  );
}

/** Tenant binding read directly from physical row columns. */
export interface RawTenantIdentity {
  name: string;
  primaryKeyValue: string;
  values: Record<string, unknown>;
}

/**
 * Reads the tenant tuple from raw database columns. Missing/null components
 * yield `undefined` (readers turn that into a binding mismatch; writers use the
 * strict instance reader and fail `ENCRYPTION_TENANT_REQUIRED`).
 */
export function rawTenantIdentity(
  binding: ResolvedTenantBinding,
  row: Record<string, unknown>,
): RawTenantIdentity | undefined {
  const stored: unknown[] = [];
  const values: Record<string, unknown> = {};
  for (const column of binding.columns) {
    const value = row[column.column];
    if (value === undefined || value === null) return undefined;
    stored.push(value);
    values[column.property] = value;
  }
  return {
    name: binding.descriptor.name,
    primaryKeyValue: canonicalPkTuple(
      binding.columns.map((column) => ({
        property: column.property,
        type: column.type,
      })),
      stored,
    ),
    values,
  };
}
