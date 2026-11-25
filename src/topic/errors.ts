export class AsynchronousSchemaError extends Error {
  constructor() {
    super(
      'Topic schema must validate synchronously; async validation is not supported.',
    );
    this.name = 'AsynchronousSchemaError';
  }
}

export class SchemaValidationError extends Error {
  constructor(readonly issues: readonly { message: string }[]) {
    super(
      `Topic schema validation failed: ${issues.map((i) => i.message).join('; ')}`,
    );
    this.name = 'SchemaValidationError';
  }
}

export class DuplicateSequenceNumberError extends Error {
  constructor(readonly seqNo: bigint) {
    super(
      `Sequence number ${seqNo} is already used by an outstanding publish.`,
    );
    this.name = 'DuplicateSequenceNumberError';
  }
}

export class MixedSequencingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MixedSequencingError';
  }
}

export class MissingSequenceNumberError extends Error {
  constructor() {
    super('Manual sequencing requires seqNo on every entry and write.');
    this.name = 'MissingSequenceNumberError';
  }
}

export class ProducerOwnershipError extends Error {
  constructor(readonly producer: string) {
    super(`Producer "${producer}" is already owned by another active writer.`);
    this.name = 'ProducerOwnershipError';
  }
}

export class TransactionNotSupportedError extends Error {
  constructor() {
    super(
      'Transactional topic operations are not part of the core/plain plan.',
    );
    this.name = 'TransactionNotSupportedError';
  }
}

export class PublishAcknowledgementError extends Error {
  constructor(
    message: string,
    readonly aggregate?: {
      acknowledged: number;
      skipped: number;
      indeterminate: number;
    },
    readonly results?: readonly { seqNo: bigint; status: string }[],
  ) {
    super(message);
    this.name = 'PublishAcknowledgementError';
  }
}
