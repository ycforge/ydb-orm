import { ProducerOwnershipError } from './errors.js';

const owners = new Map<string, symbol>();

export function acquireProducer(
  connectionName: string,
  producer: string,
): () => void {
  const key = `${connectionName}\u0000${producer}`;
  if (owners.has(key)) throw new ProducerOwnershipError(producer);
  const token = Symbol(producer);
  owners.set(key, token);
  return () => {
    if (owners.get(key) === token) owners.delete(key);
  };
}
