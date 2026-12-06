import type { StandardSchemaV1 } from '@standard-schema/spec';
import { jsonCodec, type YdbTopicCodec } from './codec.js';
import { AsynchronousSchemaError, SchemaValidationError } from './errors.js';

export interface YdbTopicDefinition<T> {
  readonly path: string;
  readonly codec: YdbTopicCodec<T>;
  readonly schema?: StandardSchemaV1<T>;
}

export function defineTopic<T>(options: {
  path: string;
  codec?: YdbTopicCodec<T>;
  schema?: StandardSchemaV1<T>;
}): YdbTopicDefinition<T> {
  if (!options.path.startsWith('/')) {
    throw new Error(
      `Topic path must be absolute (start with "/"), got: ${options.path}`,
    );
  }
  return Object.freeze({
    path: options.path,
    codec: options.codec ?? jsonCodec<T>(),
    ...(options.schema ? { schema: options.schema } : {}),
  });
}

export function validateTopicValue<T>(
  schema: StandardSchemaV1<T>,
  value: unknown,
): T {
  const result = schema['~standard'].validate(value);
  if (result instanceof Promise) {
    // The synchronous error is the contract; swallow the async result so a
    // rejection cannot surface as an unhandled rejection.
    void result.catch(() => undefined);
    throw new AsynchronousSchemaError();
  }
  if ('value' in result) return result.value;
  throw new SchemaValidationError(
    result.issues.map((issue) => ({ message: String(issue.message) })),
  );
}
