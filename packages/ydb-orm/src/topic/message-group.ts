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
