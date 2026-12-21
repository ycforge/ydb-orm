/**
 * Runs a synchronous provider body as a promise.
 *
 * The provider contracts are asynchronous because production KMS providers are
 * remote; the local implementations are synchronous, and this wrapper keeps the
 * contract semantics exact: a thrown error becomes a rejected promise, never a
 * synchronous throw.
 */
export function promiseOf<T>(body: () => T): Promise<T> {
  return Promise.resolve().then(body);
}
