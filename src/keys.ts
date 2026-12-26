import { createHash } from 'node:crypto';

export interface RowKeyOptions {
  /** The adapter's `keyPrefix`, when it has one. */
  readonly keyPrefix?: string | undefined;
  /** The model's name as stored: the schema's own, unless `modelName` changes it. */
  readonly model: string;
  readonly id: string;
}

/** The key of a row's item, for an application that writes to it in its own transactions. */
export function rowKey({ keyPrefix = '', model, id }: RowKeyOptions): { pk: string; sk: string } {
  return { pk: `${keyPrefix}${model}`, sk: id };
}

const MAX_KEY_VALUE_BYTES = 1024;

/** A value as part of a key. DynamoDB allows 2 KB in a key, so a long value becomes its hash. */
export function keyValue(value: string): string {
  return Buffer.byteLength(value) > MAX_KEY_VALUE_BYTES
    ? `sha256:${createHash('sha256').update(value).digest('hex')}`
    : value;
}
