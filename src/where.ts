import type { CleanedWhere } from 'better-auth/adapters';

export type Row = Record<string, unknown>;

export interface SortBy {
  readonly field: string;
  readonly direction: 'asc' | 'desc';
}

/**
 * Whether a row satisfies Better Auth's where clauses. Clauses fold left to
 * right, each joined to the result so far by its own connector, as Better
 * Auth's reference (in-memory) adapter does.
 */
export function matches(row: Row, where: readonly CleanedWhere[]): boolean {
  const [first] = where;
  if (first === undefined) return true;
  return where.reduce(
    (result, clause) =>
      clause.connector === 'OR'
        ? result || matchesClause(row, clause)
        : result && matchesClause(row, clause),
    matchesClause(row, first),
  );
}

export function sortRows(rows: readonly Row[], sortBy: SortBy | undefined): Row[] {
  if (sortBy === undefined) return [...rows];
  const sign = sortBy.direction === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => sign * compareForSort(a[sortBy.field], b[sortBy.field]));
}

function matchesClause(row: Row, clause: CleanedWhere): boolean {
  const insensitive = clause.mode === 'insensitive';
  const actual = normalize(row[clause.field], insensitive);
  const expected = normalize(clause.value, insensitive);

  switch (clause.operator) {
    case 'in':
      return normalizedList(clause.value, insensitive).includes(actual);
    case 'not_in':
      return !normalizedList(clause.value, insensitive).includes(actual);
    case 'contains':
      return containsValue(actual, expected);
    case 'starts_with':
      return typeof actual === 'string' && typeof expected === 'string'
        ? actual.startsWith(expected)
        : false;
    case 'ends_with':
      return typeof actual === 'string' && typeof expected === 'string'
        ? actual.endsWith(expected)
        : false;
    case 'ne':
      return expected === null ? actual != null : actual !== expected;
    case 'gt':
      return (order(actual, expected) ?? 0) > 0;
    case 'gte':
      return (order(actual, expected) ?? -1) >= 0;
    case 'lt':
      return (order(actual, expected) ?? 0) < 0;
    case 'lte':
      return (order(actual, expected) ?? 1) <= 0;
    default:
      return expected === null ? actual == null : actual === expected;
  }
}

/** Dates are stored as ISO strings, which sort in time order. */
function normalize(value: unknown, insensitive: boolean): unknown {
  if (value instanceof Date) return value.toISOString();
  return insensitive && typeof value === 'string' ? value.toLowerCase() : value;
}

function normalizedList(value: unknown, insensitive: boolean): unknown[] {
  if (!Array.isArray(value)) throw new Error('The value of in and not_in must be an array');
  return value.map((item) => normalize(item, insensitive));
}

function containsValue(actual: unknown, expected: unknown): boolean {
  if (typeof actual === 'string') return typeof expected === 'string' && actual.includes(expected);
  return Array.isArray(actual) && actual.includes(expected);
}

/** Negative, zero or positive; undefined when the two cannot be ordered. */
function order(a: unknown, b: unknown): number | undefined {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (typeof a === 'string' && typeof b === 'string') return a < b ? -1 : a > b ? 1 : 0;
  return undefined;
}

function compareForSort(a: unknown, b: unknown): number {
  if (a == null && b == null) return 0;
  if (a == null) return -1;
  if (b == null) return 1;
  if (typeof a === 'boolean' && typeof b === 'boolean') return Number(a) - Number(b);
  if (typeof a === 'string' && typeof b === 'string') return a.localeCompare(b);
  return order(a, b) ?? 0;
}
