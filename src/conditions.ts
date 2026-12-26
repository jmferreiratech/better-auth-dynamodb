import type { CleanedWhere } from 'better-auth/adapters';
import type { Row } from './where.ts';

/** The pieces of a DynamoDB condition or update, with its placeholders. */
export interface Expression {
  readonly clauses: string[];
  readonly names: Record<string, string>;
  readonly values: Record<string, unknown>;
}

const COMPARATORS: Partial<Record<string, string>> = {
  eq: '=',
  lt: '<',
  lte: '<=',
  gt: '>',
  gte: '>=',
};

/** A condition that holds while the row exists with these fields as they were read. */
export function unchangedCondition(row: Row, fields: readonly string[]) {
  const { clauses, names, values }: Expression = {
    clauses: ['attribute_exists(#pk)'],
    names: { '#pk': 'pk' },
    values: {},
  };
  [...new Set(fields)].forEach((field, position) => {
    const name = `#g${String(position)}`;
    names[name] = field;
    if (row[field] == null) {
      values[':null'] = 'NULL';
      clauses.push(`(attribute_not_exists(${name}) OR attribute_type(${name}, :null))`);
      return;
    }
    values[`:g${String(position)}`] = row[field];
    clauses.push(`${name} = :g${String(position)}`);
  });
  return {
    ConditionExpression: clauses.join(' AND '),
    ExpressionAttributeNames: names,
    ...(Object.keys(values).length === 0 ? {} : { ExpressionAttributeValues: values }),
  };
}

/**
 * The where clauses as a DynamoDB condition, or undefined when one of them has
 * no condition that means exactly the same.
 */
export function whereCondition(where: readonly CleanedWhere[]): Expression | undefined {
  const condition: Expression = {
    clauses: ['attribute_exists(#pk)'],
    names: { '#pk': 'pk' },
    values: {},
  };
  for (const [position, clause] of where.entries()) {
    const value = clause.value instanceof Date ? clause.value.toISOString() : clause.value;
    const operator = clause.operator ?? 'eq';
    const comparator = COMPARATORS[operator];
    const comparable =
      typeof value === 'string' ||
      typeof value === 'number' ||
      (typeof value === 'boolean' && operator === 'eq');
    if (
      comparator === undefined ||
      !comparable ||
      clause.mode === 'insensitive' ||
      (position > 0 && clause.connector === 'OR')
    ) {
      return undefined;
    }
    condition.names[`#w${String(position)}`] = clause.field;
    condition.values[`:w${String(position)}`] = value;
    condition.clauses.push(`#w${String(position)} ${comparator} :w${String(position)}`);
  }
  return condition;
}
