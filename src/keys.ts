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
