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

/**
 * A condition that holds while the row exists with these fields as they were
 * read. DynamoDB allows 4 KB of expression, hence the short placeholders.
 */
export function unchangedCondition(row: Row, fields: readonly string[]) {
  const { clauses, names, values }: Expression = {
    clauses: ['attribute_exists(#pk)'],
    names: { '#pk': 'pk' },
    values: {},
  };
  [...new Set(fields)].forEach((field, position) => {
    const name = `#${String(position)}`;
    const value = row[field];
    names[name] = field;
    if (value === undefined) {
      clauses.push(`attribute_not_exists(${name})`);
    } else if (value === null) {
      values[':null'] = 'NULL';
      clauses.push(`attribute_type(${name}, :null)`);
    } else {
      values[`:${String(position)}`] = value;
      clauses.push(`${name} = :${String(position)}`);
    }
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
    if (position > 0 && clause.connector === 'OR') return undefined;
    const value = clause.value instanceof Date ? clause.value.toISOString() : clause.value;
    const operator = clause.operator ?? 'eq';
    const name = `#w${String(position)}`;
    const placeholder = `:w${String(position)}`;
    if (value === null && operator === 'eq') {
      condition.names[name] = clause.field;
      condition.values[':null'] = 'NULL';
      condition.clauses.push(`(attribute_not_exists(${name}) OR attribute_type(${name}, :null))`);
      continue;
    }
    const comparator = COMPARATORS[operator];
    const comparable =
      typeof value === 'string' ||
      typeof value === 'number' ||
      (typeof value === 'boolean' && operator === 'eq');
    if (comparator === undefined || !comparable || clause.mode === 'insensitive') return undefined;
    condition.names[name] = clause.field;
    condition.values[placeholder] = value;
    condition.clauses.push(`${name} ${comparator} ${placeholder}`);
  }
  return condition;
}
