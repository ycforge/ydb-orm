/** Codec of a topic payload: bytes <-> typed value. */
export interface YdbTopicCodec<T> {
  readonly contentType: string;
  encode(value: T): Uint8Array;
  decode(bytes: Uint8Array): T;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function jsonCodec<T>(): YdbTopicCodec<T> {
  return {
    contentType: 'application/json',
    encode: (value) => {
      const json = JSON.stringify(value);
      // `undefined` (and functions/symbols) stringify to undefined; publishing
      // empty bytes would silently corrupt the payload.
      if (json === undefined)
        throw new TypeError(
          'Cannot encode a value as JSON: result is undefined.',
        );
      return encoder.encode(json);
    },
    decode: (bytes) => JSON.parse(decoder.decode(bytes)) as T,
  };
}

export function textCodec(): YdbTopicCodec<string> {
  return {
    contentType: 'text/plain; charset=utf-8',
    encode: (value) => encoder.encode(value),
    decode: (bytes) => decoder.decode(bytes),
  };
}

export function bytesCodec(): YdbTopicCodec<Uint8Array> {
  return {
    contentType: 'application/octet-stream',
    encode: (value) => value,
    decode: (bytes) => bytes,
  };
}
