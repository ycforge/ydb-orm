/**
 * DI token of the optional query cache provider.
 *
 * The token is defined in the core package so the official NestJS
 * integration can share the exact same symbol. Core itself does not use DI.
 */
export const YDB_CACHE_PROVIDER = Symbol('YDB_CACHE_PROVIDER');
