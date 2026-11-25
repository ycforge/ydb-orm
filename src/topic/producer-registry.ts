import { ProducerOwnershipError } from './errors.js';

// Nested map keeps connection and producer names unambiguous: no delimiter
// encoding can collide for arbitrary string inputs.
const owners = new Map<string, Map<string, symbol>>();

export function acquireProducer(
  connectionName: string,
  producer: string,
): () => void {
  let producers = owners.get(connectionName);
  if (producers === undefined) {
    producers = new Map<string, symbol>();
    owners.set(connectionName, producers);
  }
  if (producers.has(producer)) throw new ProducerOwnershipError(producer);
  const token = Symbol(producer);
  producers.set(producer, token);
  return () => {
    if (producers.get(producer) !== token) return;
    producers.delete(producer);
    if (producers.size === 0 && owners.get(connectionName) === producers) {
      owners.delete(connectionName);
    }
  };
}
