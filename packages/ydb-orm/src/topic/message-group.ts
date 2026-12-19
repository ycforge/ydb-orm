/**
 * YDB message groups (`message_group_id`) bind writes to a partition and give
 * ordering for the `(producer, messageGroupId)` pair within one writer.
 *
 * YDB documents `producer_id`/`message_group_id` as arbitrary strings up to
 * 2048 characters. The limit is checked in UTF-16 code units, which is
 * conservative for astral characters.
 */
export const TOPIC_MESSAGE_GROUP_MAX_LENGTH = 2048;

export const TOPIC_MESSAGE_GROUP_ERROR_CODES = [
  'TOPIC_MESSAGE_GROUP_INVALID',
  'TOPIC_MESSAGE_GROUP_CONFLICT',
] as const;

export type TopicMessageGroupErrorCode =
  (typeof TOPIC_MESSAGE_GROUP_ERROR_CODES)[number];

/** Deterministic failure of the message group option validation. */
export class TopicMessageGroupError extends Error {
  readonly code: TopicMessageGroupErrorCode;
  readonly messageGroupId?: string;

  constructor(
    code: TopicMessageGroupErrorCode,
    detail: string,
    messageGroupId?: string,
  ) {
    super(`${code}: ${detail}`);
    this.name = 'TopicMessageGroupError';
    this.code = code;
    if (messageGroupId !== undefined) this.messageGroupId = messageGroupId;
  }
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Validates the message group option before any SDK resource is created.
 *
 * `partitionId` and `messageGroupId` are mutually exclusive: the SDK rejects
 * the pair itself, but its bare `Error` is replaced with a deterministic code.
 * Values are never trimmed or truncated.
 */
export function assertMessageGroupOptions(options: {
  messageGroupId?: unknown;
  partitionId?: bigint;
}): void {
  const { messageGroupId, partitionId } = options;
  if (messageGroupId === undefined) return;
  if (typeof messageGroupId !== 'string') {
    throw new TopicMessageGroupError(
      'TOPIC_MESSAGE_GROUP_INVALID',
      `messageGroupId must be a string, got ${typeof messageGroupId}.`,
    );
  }
  if (messageGroupId.trim().length === 0) {
    throw new TopicMessageGroupError(
      'TOPIC_MESSAGE_GROUP_INVALID',
      'messageGroupId must be a non-empty string.',
      messageGroupId,
    );
  }
  if (messageGroupId.length > TOPIC_MESSAGE_GROUP_MAX_LENGTH) {
    throw new TopicMessageGroupError(
      'TOPIC_MESSAGE_GROUP_INVALID',
      `messageGroupId must be at most ${TOPIC_MESSAGE_GROUP_MAX_LENGTH} ` +
        `characters, got ${messageGroupId.length}.`,
      messageGroupId,
    );
  }
  if (hasControlCharacter(messageGroupId)) {
    throw new TopicMessageGroupError(
      'TOPIC_MESSAGE_GROUP_INVALID',
      'messageGroupId must not contain control characters ' +
        '(U+0000-U+001F, U+007F).',
      messageGroupId,
    );
  }
  if (partitionId !== undefined) {
    throw new TopicMessageGroupError(
      'TOPIC_MESSAGE_GROUP_CONFLICT',
      'messageGroupId and partitionId are mutually exclusive; pass at most ' +
        `one (messageGroupId="${messageGroupId}").`,
      messageGroupId,
    );
  }
}

/**
 * Resolves the producer of a grouped write.
 *
 * YDB currently requires the writer init request to carry equal `producer_id`
 * and `message_group_id` (the restriction is documented as temporary). The
 * client therefore defaults an omitted producer to the group and rejects a
 * mismatched pair before any SDK resource or producer claim exists.
 *
 * Returns the effective producer: the explicit one when no group is set, the
 * group when the producer is omitted, or the (equal) producer otherwise.
 */
export function resolveMessageGroupProducer(options: {
  producer?: string;
  messageGroupId?: string;
}): string | undefined {
  const { producer, messageGroupId } = options;
  if (messageGroupId === undefined) return producer;
  if (producer === undefined) return messageGroupId;
  if (producer !== messageGroupId) {
    throw new TopicMessageGroupError(
      'TOPIC_MESSAGE_GROUP_CONFLICT',
      'producer and messageGroupId must be equal: YDB currently requires ' +
        'the writer init request to use the same producer_id and ' +
        'message_group_id (got producer=' +
        `${JSON.stringify(producer)}, messageGroupId=` +
        `${JSON.stringify(messageGroupId)}); the restriction will be lifted ` +
        'in a future YDB release.',
      messageGroupId,
    );
  }
  return producer;
}

/**
 * The high-level publishing API targets a message group, never a partition: it
 * does not forward `partitionId` to the SDK, so a JavaScript caller that passes
 * it must not have it dropped silently.
 *
 * With a group as well the pair is a conflict (the raw facade rejects the same
 * pair); a partition alone is unsupported by this API.
 */
export function assertNoPartitionTargeting(options: {
  partitionId?: unknown;
  messageGroupId?: unknown;
}): void {
  if (options.partitionId === undefined) return;
  if (options.messageGroupId !== undefined) {
    const group =
      typeof options.messageGroupId === 'string'
        ? `"${options.messageGroupId}"`
        : `<${typeof options.messageGroupId}>`;
    throw new TopicMessageGroupError(
      'TOPIC_MESSAGE_GROUP_CONFLICT',
      'partitionId is not supported by the high-level API; pass ' +
        'messageGroupId only, or use topics.raw.createWriter to target a ' +
        `partition (messageGroupId=${group}).`,
    );
  }
  throw new TopicMessageGroupError(
    'TOPIC_MESSAGE_GROUP_INVALID',
    'partitionId is not supported by the high-level API; use ' +
      'topics.raw.createWriter to target a partition explicitly.',
  );
}
