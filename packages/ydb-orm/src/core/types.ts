/** Runtime TypeScript type of a YDB `Uuid` column. */
export type Uuid = string;

/** Runtime TypeScript type of a YDB `Utf8` column. */
export type Utf8 = string;

export type YdbPrimitive =
  | 'Uuid'
  | 'Utf8'
  | 'Bytes'
  | 'Int32'
  | 'Int64'
  | 'Bool'
  | 'Double'
  | 'Float'
  | 'Date'
  | 'Datetime'
  | 'Timestamp'
  | 'Json'
  | 'JsonDocument';
