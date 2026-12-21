import type { YdbEntityMetadata } from '../../metadata/entity-metadata.js';
import { canonicalStoredValue } from '../../core/canonical-value.js';
import type { YdbEncryptionContext } from '../ydb-encryption-provider.interface.js';
import type { YdbBlindIndexProvider } from '../ydb-encryption-provider.interface.js';
import type {
  ResolvedEntityEncryptionConfig,
  ResolvedTenantBinding,
} from '../config/effective-config.js';
import type { YdbEnvelopeBlindIndexProvider } from '../providers/blind-index-provider.interface.js';
import { YdbEncryptionError } from '../errors.js';
import {
  encodeEntityDomainPreimage,
  encodeTenantDomainPreimage,
} from './domain.js';
import { isPresenceOnlyValue } from '../../persistence/where-presence.js';

/**
 * Blind-index search resolution (spec §13.2/§13.3, contract H.3/H.4).
 *
 * `full`/`per-tenant` searches need the row tenant: fixed tenant FK values in
 * the predicate are preferred, a complete entity PK is resolved through a
 * projection SELECT by the caller, everything else fails
 * `ENCRYPTION_TENANT_UNRESOLVED`. `per-entity` needs no tenant. Cross-tenant
 * `$or`/`$in` search is not supported in this release.
 *
 * Writes use only the write provider (see `YdbEnvelopeWriter`); search computes
 * one candidate hash per effective read provider, plus the legacy preimage when
 * `legacy.readFallback` is enabled, and deduplicates them.
 */

/** Resolved tenant identity used by a blind-index search. */
export interface YdbBlindIndexTenant {
  name: string;
  primaryKeyValue: string;
}

/** Domain + providers of one search, shared by all blind-index leaves. */
export interface YdbBlindIndexSearchPlan {
  entityName: string;
  tableName: string;
  domain: 'tenant' | 'entity';
  /** Present exactly for the tenant domain. */
  tenant?: YdbBlindIndexTenant;
  /** Every effective read provider, in configuration order. */
  providers: readonly YdbEnvelopeBlindIndexProvider[];
  /** Legacy preimage candidate, present only with `legacy.readFallback`. */
  legacyProvider?: YdbBlindIndexProvider;
}

/** Result of scanning a WHERE predicate for blind-index leaves. */
export interface YdbBlindIndexPredicateAnalysis {
  /** True when at least one blind-index leaf was found. */
  present: boolean;
  /** Distinct tenants seen by the leaves (canonical `pk:v1`). */
  tenants: YdbBlindIndexTenant[];
  /** Leaves with a fully fixed tenant, but disagreeing across branches. */
  crossTenant: boolean;
  /** At least one leaf has no fixed tenant (PK projection may resolve it). */
  unresolved: boolean;
}

type ConstraintState =
  { kind: 'fixed'; value: unknown } | { kind: 'multi' } | { kind: 'unknown' };

type TenantConstraints = Map<string, ConstraintState>;

interface Leaf {
  field: string;
  constraints: TenantConstraints;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function operatorKeys(value: Record<string, unknown>): string[] {
  return Object.keys(value).filter((key) => key.startsWith('$'));
}

function sameScalar(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (left instanceof Uint8Array && right instanceof Uint8Array) {
    if (left.length !== right.length) return false;
    for (let index = 0; index < left.length; index += 1) {
      if (left[index] !== right[index]) return false;
    }
    return true;
  }
  if (left instanceof Date && right instanceof Date) {
    return left.getTime() === right.getTime();
  }
  return false;
}

/**
 * Reads a tenant-column predicate into a constraint state. Only direct scalar
 * equality and `$eq` fix a value; `$in` with one distinct value is equivalent
 * and allowed, more values are marked `multi`. Any other operator (or a
 * non-scalar object) leaves the tenant unresolved.
 */
function readConstraint(value: unknown): ConstraintState {
  if (value === undefined || value === null) return { kind: 'unknown' };
  if (!isPlainObject(value) || value instanceof Uint8Array) {
    return { kind: 'fixed', value };
  }
  const ops = operatorKeys(value);
  if (!ops.length) return { kind: 'unknown' };
  if (ops.length === 1 && ops[0] === '$eq') {
    const operand = value.$eq;
    if (operand === undefined || operand === null) return { kind: 'unknown' };
    if (isPlainObject(operand) && !(operand instanceof Uint8Array)) {
      return { kind: 'unknown' };
    }
    return { kind: 'fixed', value: operand };
  }
  if (ops.length === 1 && ops[0] === '$in') {
    const list = value.$in;
    if (!Array.isArray(list) || list.length === 0) return { kind: 'unknown' };
    const first = list[0];
    if (first === undefined || first === null) return { kind: 'unknown' };
    const distinct = list.every((item) => sameScalar(item, first));
    return distinct ? { kind: 'fixed', value: first } : { kind: 'multi' };
  }
  return { kind: 'unknown' };
}

/** Merges an equality into the accumulated constraint map (AND semantics). */
function mergeConstraint(
  constraints: TenantConstraints,
  column: string,
  next: ConstraintState,
): ConstraintState {
  if (next.kind === 'unknown') {
    const current = constraints.get(column);
    if (current !== undefined && current.kind !== 'unknown') return current;
    constraints.set(column, next);
    return next;
  }
  const current = constraints.get(column);
  if (current === undefined) {
    constraints.set(column, next);
    return next;
  }
  if (current.kind === 'multi' || next.kind === 'multi') {
    constraints.set(column, { kind: 'multi' });
    return { kind: 'multi' };
  }
  if (
    current.kind === 'fixed' &&
    next.kind === 'fixed' &&
    !sameScalar(current.value, next.value)
  ) {
    constraints.set(column, { kind: 'multi' });
    return { kind: 'multi' };
  }
  constraints.set(column, next);
  return next;
}

/** Collects tenant equalities from this node and nested `$and` groups only. */
function collectAndConstraints(
  node: Record<string, unknown>,
  inherited: TenantConstraints,
  tenantColumns: ReadonlySet<string>,
): TenantConstraints {
  const constraints: TenantConstraints = new Map(inherited);
  for (const [key, value] of Object.entries(node)) {
    if (value === undefined) continue;
    if (tenantColumns.has(key)) {
      mergeConstraint(constraints, key, readConstraint(value));
      continue;
    }
    if (key !== '$and' || !Array.isArray(value)) continue;
    for (const sub of value) {
      if (!isPlainObject(sub)) continue;
      for (const [subKey, subValue] of Object.entries(
        collectAndConstraints(sub, constraints, tenantColumns),
      )) {
        constraints.set(subKey, subValue);
      }
    }
  }
  return constraints;
}

/**
 * Walks the predicate and records every blind-index leaf with the effective
 * tenant constraints of its AND path. `$or` branches inherit only the outer
 * constraints, so different branch tenants are detected as cross-tenant.
 */
function collectLeaves(
  node: Record<string, unknown>,
  inherited: TenantConstraints,
  tenantColumns: ReadonlySet<string>,
  blindIndexFields: ReadonlySet<string>,
  leaves: Leaf[],
): void {
  const constraints = collectAndConstraints(node, inherited, tenantColumns);

  for (const [key, value] of Object.entries(node)) {
    if (value === undefined) continue;
    if (blindIndexFields.has(key) && !isPresenceOnlyValue(value)) {
      leaves.push({ field: key, constraints: new Map(constraints) });
    }
  }

  for (const [key, value] of Object.entries(node)) {
    if (value === undefined) continue;
    if ((key !== '$and' && key !== '$or') || !Array.isArray(value)) continue;
    // Every direct equality and `$and` constraint of this node applies to
    // each `$or` branch. `collectAndConstraints` clones the inherited map, so
    // a branch's own constraints never leak to its siblings.
    for (const sub of value) {
      if (!isPlainObject(sub)) continue;
      collectLeaves(sub, constraints, tenantColumns, blindIndexFields, leaves);
    }
  }
}

function tenantColumnsOf(
  binding: ResolvedTenantBinding | undefined,
): ReadonlySet<string> {
  return new Set(binding?.columns.map((column) => column.column) ?? []);
}

/**
 * Scans a WHERE object for blind-index leaves of an enrolled entity.
 *
 * Returns `present: false` when no encrypted blind-index field is filtered, so
 * ordinary reads never pay an extra query and keep their exact legacy SQL.
 */
export function analyzeBlindIndexPredicates(
  meta: YdbEntityMetadata,
  binding: ResolvedTenantBinding | undefined,
  where: Record<string, unknown>,
): YdbBlindIndexPredicateAnalysis {
  const blindIndexFields = new Set(
    meta.encryptedFields
      .filter((field) => field.blindIndex)
      .map((field) => field.propertyKey),
  );
  if (!blindIndexFields.size) {
    return {
      present: false,
      tenants: [],
      crossTenant: false,
      unresolved: false,
    };
  }
  const tenantColumns = tenantColumnsOf(binding);
  const leaves: Leaf[] = [];
  collectLeaves(where, new Map(), tenantColumns, blindIndexFields, leaves);
  if (!leaves.length) {
    return {
      present: false,
      tenants: [],
      crossTenant: false,
      unresolved: false,
    };
  }
  if (!binding) {
    // `per-entity` has no tenant domain: presence alone is enough.
    return {
      present: true,
      tenants: [],
      crossTenant: false,
      unresolved: false,
    };
  }

  const tenants = new Map<string, YdbBlindIndexTenant>();
  let crossTenant = false;
  let unresolved = false;
  for (const leaf of leaves) {
    const values: unknown[] = [];
    let complete = true;
    for (const column of binding?.columns ?? []) {
      const state = leaf.constraints.get(column.column);
      if (state === undefined || state.kind === 'unknown') {
        complete = false;
        break;
      }
      if (state.kind === 'multi') {
        crossTenant = true;
        complete = false;
        break;
      }
      values.push(state.value);
    }
    if (!complete) {
      unresolved = true;
      continue;
    }
    const identity = bindingIdentity(binding, values);
    tenants.set(identity.primaryKeyValue, identity);
  }

  if (!crossTenant && tenants.size > 1) crossTenant = true;
  return {
    present: true,
    tenants: [...tenants.values()],
    crossTenant,
    unresolved: unresolved || tenants.size === 0,
  };
}

function bindingIdentity(
  binding: ResolvedTenantBinding,
  values: readonly unknown[],
): YdbBlindIndexTenant {
  return {
    name: binding.descriptor.name,
    primaryKeyValue: JSON.stringify([
      'pk:v1',
      binding.columns.map((column, index) => [
        column.property,
        column.type,
        canonicalStoredValue(column.type, values[index]),
      ]),
    ]),
  };
}

/**
 * Effective domain providers: the envelope read set, or the configured legacy
 * blind-index provider when the connection omitted the envelope role. Writes
 * already fall back to that provider (with the new domain preimage), so search
 * must use the same domain rather than silently returning no matches.
 */
function domainProviders(
  config: ResolvedEntityEncryptionConfig,
  entityName: string,
): readonly YdbEnvelopeBlindIndexProvider[] {
  const providers = config.blindIndex?.read;
  if (providers && providers.length) return providers;
  const legacy = config.legacy.blindIndexProvider;
  if (legacy) {
    return [legacy as unknown as YdbEnvelopeBlindIndexProvider];
  }
  throw new YdbEncryptionError(
    'ENCRYPTION_MODE_INVALID',
    `blind-index search on ${entityName} requires at least one blind-index ` +
      `provider (encryption.blindIndex.readProviders)`,
    { entity: entityName },
  );
}

/** Builds the tenant-domain plan of a resolved tenant. */
export function buildTenantDomainSearchPlan(args: {
  entityName: string;
  tableName: string;
  tenant: YdbBlindIndexTenant;
  config: ResolvedEntityEncryptionConfig;
}): YdbBlindIndexSearchPlan {
  const providers = domainProviders(args.config, args.entityName);
  const legacy = legacyCandidate(args.config);
  return {
    entityName: args.entityName,
    tableName: args.tableName,
    domain: 'tenant',
    tenant: args.tenant,
    providers,
    ...(legacy !== undefined ? { legacyProvider: legacy } : {}),
  };
}

/** Builds the per-entity domain plan (no tenant identity required). */
export function buildEntityDomainSearchPlan(args: {
  entityName: string;
  tableName: string;
  config: ResolvedEntityEncryptionConfig;
}): YdbBlindIndexSearchPlan {
  const providers = domainProviders(args.config, args.entityName);
  const legacy = legacyCandidate(args.config);
  return {
    entityName: args.entityName,
    tableName: args.tableName,
    domain: 'entity',
    providers,
    ...(legacy !== undefined ? { legacyProvider: legacy } : {}),
  };
}

function legacyCandidate(
  config: ResolvedEntityEncryptionConfig,
): YdbBlindIndexProvider | undefined {
  if (!config.legacy.readFallback) return undefined;
  const provider = config.legacy.blindIndexProvider;
  if (!provider) {
    throw new YdbEncryptionError(
      'ENCRYPTION_LEGACY_PROVIDER_MISSING',
      'legacy.readFallback is enabled but no legacy blind-index provider is configured',
    );
  }
  return provider;
}

function contextOf(
  plan: YdbBlindIndexSearchPlan,
  field: string,
): YdbEncryptionContext {
  return {
    entityName: plan.entityName,
    tableName: plan.tableName,
    fieldName: field,
    aadFields: {},
  };
}

/**
 * Candidate blind-index hashes of one plaintext: every effective read provider
 * under the enabled domain, plus the legacy preimage when `readFallback` is on.
 * Duplicates are removed while preserving provider order.
 */
export async function hashBlindIndexCandidates(
  plan: YdbBlindIndexSearchPlan,
  field: string,
  plaintext: string,
): Promise<string[]> {
  const context = contextOf(plan, field);
  const candidates: string[] = [];
  const seen = new Set<string>();
  const add = (value: string) => {
    if (seen.has(value)) return;
    seen.add(value);
    candidates.push(value);
  };

  for (const provider of plan.providers) {
    const preimage =
      plan.domain === 'tenant'
        ? encodeTenantDomainPreimage(
            plan.tenant!.name,
            plan.tenant!.primaryKeyValue,
            plaintext,
          )
        : encodeEntityDomainPreimage(plan.tableName, plaintext);
    add(await provider.hash(preimage, context));
  }
  if (plan.legacyProvider) {
    add(await plan.legacyProvider.hash(plaintext, context));
  }
  return candidates;
}
