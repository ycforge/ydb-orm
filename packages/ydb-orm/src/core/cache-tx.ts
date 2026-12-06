import type { ActiveTransactionContext } from '../transaction/transaction-context.js';

/** A deferred cache eviction waiting for transaction commit. */
export type PendingCacheEvict = () => Promise<void>;

const pending = new WeakMap<ActiveTransactionContext, PendingCacheEvict[]>();

/** Queues a cache eviction to run when the transaction commits. */
export function queueCacheEvict(
  ctx: ActiveTransactionContext,
  task: PendingCacheEvict,
): void {
  const list = pending.get(ctx);
  if (list) list.push(task);
  else pending.set(ctx, [task]);
}

/**
 * Runs (and clears) all evictions queued for the transaction.
 * Called from the native onCommit hook; safe to call twice.
 */
export async function flushCacheEvictsForContext(
  ctx: ActiveTransactionContext,
): Promise<void> {
  const list = pending.get(ctx);
  if (!list) return;
  pending.delete(ctx);
  for (const task of list) await task();
}

/** Drops queued evictions without running them (rollback path). */
export function discardCacheEvictsForContext(
  ctx: ActiveTransactionContext,
): void {
  pending.delete(ctx);
}
