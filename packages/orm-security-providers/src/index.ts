/**
 * `@ycforge/orm-security-providers` — local implementations of the
 * algorithm-agnostic `@ycforge/ydb-orm` envelope-encryption provider contracts.
 *
 * The public surface is an explicit allowlist: provider classes, their options,
 * stable default IDs and the stack factory. Nothing from the core package is
 * re-exported here; import contracts from `@ycforge/ydb-orm` directly.
 */
export type { LocalProviderWarningSink } from './warning.js';
