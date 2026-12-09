/**
 * Domain-separated blind-index preimages (spec §13.1, contract H.3).
 *
 * The ORM owns tenant/entity domain separation; the provider owns the actual
 * deterministic hash. Length prefixes make the preimage unambiguous. TEK/EEK
 * rotation never changes these values; a tenant move recomputes tenant domains.
 */
export const BLIND_INDEX_DOMAIN_VERSION = 1;

/** Tenant-domain preimage for `full` and `per-tenant` writes. */
export function encodeTenantDomainPreimage(
  tenantName: string,
  tenantPkValue: string,
  plaintext: string,
): string {
  return `bd1:${tenantName.length}:${tenantName}:${tenantPkValue.length}:${tenantPkValue}:${plaintext.length}:${plaintext}`;
}

/** Entity-domain preimage for `per-entity` writes. */
export function encodeEntityDomainPreimage(
  tableName: string,
  plaintext: string,
): string {
  return `bd1e:${tableName.length}:${tableName}:${plaintext.length}:${plaintext}`;
}
