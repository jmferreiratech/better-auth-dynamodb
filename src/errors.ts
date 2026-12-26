/** Another row already holds this value in a field the schema marks as unique. */
export class UniqueConstraintError extends Error {
  readonly model: string;

  constructor(model: string) {
    super(`A row of ${model} with the same unique value already exists`);
    this.name = 'UniqueConstraintError';
    this.model = model;
  }
}
