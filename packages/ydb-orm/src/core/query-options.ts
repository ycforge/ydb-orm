import type { YdbExecutor } from './interfaces.js';
import type { QueryCacheOption } from './query-cache.js';

export interface QueryOptions {
  /** Transaction / executor */
  trx?: YdbExecutor;
  /** AbortSignal for cancellation */
  signal?: AbortSignal;
  /** Timeout in milliseconds */
  timeout?: number;
  /**
   * Query idempotency marker (#27). Passed to SDK as
   * `.idempotent(true)` and allows the ORM retry policy to retry the query
   * on transient errors (ABORTED/UNAVAILABLE/OVERLOADED).
   *
   * WITHOUT the marker the query runs EXACTLY ONCE even with the
   * policy enabled (`YdbModuleOptions.retry`): retrying an unknown write
   * after an ambiguous transport failure could duplicate side effects.
   * Mark only operations that are safe to repeat (idempotent SELECT,
   * INSERT with fixed PK, etc.).
   */
  idempotent?: boolean;
  /** Maximum rows in SELECT. Without an explicit value findAll returns all matching rows. */
  limit?: number;
  /** Offset for SELECT */
  offset?: number;
  /** Specific columns for SELECT (instead of SELECT *) */
  select?: string[];
  /**
   * Read-through cache control: false bypasses the @YdbCache policy,
   * an object enables caching with an explicit TTL (ttlMs > 0, finite).
   * Ignored whenever a transaction is active (read-your-writes).
   */
  cache?: QueryCacheOption;
}

/** Ordering entry accepted by findAll()/findBy() options. */
export interface FindOptions extends QueryOptions {
  orderBy?: (string | [string, 'ASC' | 'DESC'])[];
}
