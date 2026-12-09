import { describe, it, expect } from '@jest/globals';
import {
  assertMessageGroupOptions,
  assertNoPartitionTargeting,
  resolveMessageGroupProducer,
  TOPIC_MESSAGE_GROUP_MAX_LENGTH,
  TopicMessageGroupError,
} from './message-group.js';

function codeOf(run: () => void): string | undefined {
  try {
    run();
    return undefined;
  } catch (error) {
    return (error as TopicMessageGroupError).code;
  }
}

describe('assertMessageGroupOptions', () => {
  it('accepts an omitted group and a non-empty string', () => {
    expect(() => assertMessageGroupOptions({})).not.toThrow();
    expect(() =>
      assertMessageGroupOptions({ messageGroupId: 'account-42' }),
    ).not.toThrow();
  });

  it('accepts exactly the maximum length and rejects one more', () => {
    expect(() =>
      assertMessageGroupOptions({
        messageGroupId: 'x'.repeat(TOPIC_MESSAGE_GROUP_MAX_LENGTH),
      }),
    ).not.toThrow();
    expect(() =>
      assertMessageGroupOptions({
        messageGroupId: 'x'.repeat(TOPIC_MESSAGE_GROUP_MAX_LENGTH + 1),
      }),
    ).toThrow(
      `must be at most ${TOPIC_MESSAGE_GROUP_MAX_LENGTH} characters, got ${
        TOPIC_MESSAGE_GROUP_MAX_LENGTH + 1
      }`,
    );
  });

  it('rejects a non-string', () => {
    expect(() => assertMessageGroupOptions({ messageGroupId: 42 })).toThrow(
      'messageGroupId must be a string, got number.',
    );
    expect(() => assertMessageGroupOptions({ messageGroupId: null })).toThrow(
      'messageGroupId must be a string, got object.',
    );
  });

  it('rejects empty and whitespace-only values without trimming', () => {
    for (const messageGroupId of ['', '   ', '\t']) {
      expect(codeOf(() => assertMessageGroupOptions({ messageGroupId }))).toBe(
        'TOPIC_MESSAGE_GROUP_INVALID',
      );
    }
    expect(() =>
      assertMessageGroupOptions({ messageGroupId: ' account-42 ' }),
    ).not.toThrow();
  });

  it('rejects control characters', () => {
    for (const messageGroupId of ['a\u0000b', 'a\u001fb', 'a\u007fb', 'a\nb']) {
      expect(() => assertMessageGroupOptions({ messageGroupId })).toThrow(
        'must not contain control characters',
      );
    }
  });

  it('rejects a group together with partitionId as a conflict', () => {
    expect(
      codeOf(() =>
        assertMessageGroupOptions({ messageGroupId: 'g', partitionId: 1n }),
      ),
    ).toBe('TOPIC_MESSAGE_GROUP_CONFLICT');
    expect(() =>
      assertMessageGroupOptions({ messageGroupId: 'g', partitionId: 1n }),
    ).toThrow('messageGroupId="g"');
    // partitionId alone is not a message group option.
    expect(() => assertMessageGroupOptions({ partitionId: 1n })).not.toThrow();
  });

  it('validates the format before the conflict and keeps the id on the error', () => {
    let caught: TopicMessageGroupError | undefined;
    try {
      assertMessageGroupOptions({ messageGroupId: '', partitionId: 1n });
    } catch (error) {
      caught = error as TopicMessageGroupError;
    }
    expect(caught).toBeInstanceOf(TopicMessageGroupError);
    expect(caught?.code).toBe('TOPIC_MESSAGE_GROUP_INVALID');
    expect(caught?.message).toBe(
      'TOPIC_MESSAGE_GROUP_INVALID: messageGroupId must be a non-empty string.',
    );
    expect(caught?.name).toBe('TopicMessageGroupError');
  });
});

describe('assertNoPartitionTargeting', () => {
  it('accepts options without a partition selector', () => {
    expect(() => assertNoPartitionTargeting({})).not.toThrow();
    expect(() =>
      assertNoPartitionTargeting({ messageGroupId: 'account-42' }),
    ).not.toThrow();
    expect(() =>
      assertNoPartitionTargeting({ partitionId: undefined }),
    ).not.toThrow();
  });

  it('rejects a partition selector on its own as invalid', () => {
    let caught: TopicMessageGroupError | undefined;
    try {
      assertNoPartitionTargeting({ partitionId: 1n });
    } catch (error) {
      caught = error as TopicMessageGroupError;
    }
    expect(caught).toBeInstanceOf(TopicMessageGroupError);
    expect(caught?.code).toBe('TOPIC_MESSAGE_GROUP_INVALID');
    expect(caught?.message).toContain('partitionId is not supported');
    expect(caught?.message).toContain('topics.raw.createWriter');
  });

  it('rejects a partition selector together with a group as a conflict', () => {
    expect(
      codeOf(() =>
        assertNoPartitionTargeting({
          partitionId: 1n,
          messageGroupId: 'account-42',
        }),
      ),
    ).toBe('TOPIC_MESSAGE_GROUP_CONFLICT');
    expect(() =>
      assertNoPartitionTargeting({
        partitionId: 1n,
        messageGroupId: 'account-42',
      }),
    ).toThrow('messageGroupId="account-42"');
  });
});

describe('resolveMessageGroupProducer', () => {
  it('keeps an explicit producer when no group is set', () => {
    expect(resolveMessageGroupProducer({ producer: 'p1' })).toBe('p1');
    expect(resolveMessageGroupProducer({})).toBeUndefined();
  });

  it('defaults an omitted producer to the group', () => {
    expect(resolveMessageGroupProducer({ messageGroupId: 'g1' })).toBe('g1');
  });

  it('accepts an explicit producer equal to the group', () => {
    expect(
      resolveMessageGroupProducer({ producer: 'g1', messageGroupId: 'g1' }),
    ).toBe('g1');
  });

  it('rejects a producer that differs from the group', () => {
    let caught: TopicMessageGroupError | undefined;
    try {
      resolveMessageGroupProducer({ producer: 'p1', messageGroupId: 'g1' });
    } catch (error) {
      caught = error as TopicMessageGroupError;
    }
    expect(caught).toBeInstanceOf(TopicMessageGroupError);
    expect(caught?.code).toBe('TOPIC_MESSAGE_GROUP_CONFLICT');
    expect(caught?.messageGroupId).toBe('g1');
    expect(caught?.message).toContain('must be equal');
    expect(caught?.message).toContain('producer="p1"');
    expect(caught?.message).toContain('messageGroupId="g1"');
    expect(caught?.message).toContain('lifted');
  });
});
