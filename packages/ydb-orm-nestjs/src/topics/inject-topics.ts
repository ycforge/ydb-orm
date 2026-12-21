import { Inject } from '@nestjs/common';
import { getTopicsToken, getTopicsConsumerManagerToken } from '../constants.js';

/** Injects the topics facade of a configuration (the @InjectQueue analogue). */
export function InjectTopics(
  connectionName?: string,
): ReturnType<typeof Inject> {
  return Inject(getTopicsToken(connectionName));
}

/** Injects the consumer manager of a configuration. */
export function InjectTopicsConsumerManager(
  connectionName?: string,
): ReturnType<typeof Inject> {
  return Inject(getTopicsConsumerManagerToken(connectionName));
}
