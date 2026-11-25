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
    encode: (value) => encoder.encode(JSON.stringify(value)),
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
