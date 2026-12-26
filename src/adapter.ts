import {
  type DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  type QueryCommandInput,
  TransactWriteCommand,
  type TransactWriteCommandInput,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  type AdapterFactoryConfig,
  type CleanedWhere,
  createAdapterFactory,
  type CustomAdapter,
} from 'better-auth/adapters';
import type { BetterAuthDBSchema } from 'better-auth/db';
import { setTimeout as sleep } from 'node:timers/promises';
import { unchangedCondition, whereCondition } from './conditions.ts';
import { UniqueConstraintError } from './errors.ts';
import { keyValue, rowKey } from './keys.ts';
import { matches, type Row, type SortBy, sortRows } from './where.ts';

/** The fields of a model that each index looks up. */
export type IndexedFields = Partial<Record<IndexName, string>>;

export interface DynamoDBAdapterOptions {
  readonly client: DynamoDBDocumentClient;
  readonly tableName: string;
  /** Put before every partition key, to share a table with other data. Default: none. */
  readonly keyPrefix?: string | undefined;
  /** Replaces the indexed fields of the models it names; the others keep the default. */
  readonly indexes?: Readonly<Record<string, IndexedFields>> | undefined;
  readonly debugLogs?: AdapterFactoryConfig['debugLogs'];
}

type IndexName = 'gsi1' | 'gsi2';
type WriteOperation = NonNullable<TransactWriteCommandInput['TransactItems']>[number];

/** `changed`: the row or a marker is not as it was read. `busy`: another transaction holds an item. */
type WriteResult = 'written' | 'changed' | 'duplicate' | 'busy';

interface ModelTarget {
  readonly model: string;
  readonly modelKey?: string | undefined;
}

/** The fields Better Auth looks each model up by most often. */
const DEFAULT_INDEXES: Readonly<Record<string, IndexedFields>> = {
  user: { gsi1: 'email' },
  session: { gsi1: 'token', gsi2: 'userId' },
  account: { gsi1: 'userId', gsi2: 'accountId' },
  verification: { gsi1: 'identifier' },
  rateLimit: { gsi1: 'key' },
  apikey: { gsi1: 'key', gsi2: 'referenceId' },
};

/** The models whose rows DynamoDB deletes after `expiresAt`: past it, nothing needs them. */
const EXPIRING_MODELS: readonly string[] = ['session', 'verification'];

const INDEX_NAMES: readonly IndexName[] = ['gsi1', 'gsi2'];
const STORAGE_ATTRIBUTES = ['pk', 'sk', 'gsi1pk', 'gsi1sk', 'gsi2pk', 'gsi2sk', 'ttl'];
const MARKER_SORT_KEY = 'unique';
const MAX_WRITE_ATTEMPTS = 12;
const MAX_BACKOFF_MS = 200;
/** Waits before asking an index again, which may lag behind a row just written. */
const INDEX_RETRY_MS = [50, 100, 200];

/**
 * Better Auth's storage on one DynamoDB table. A row of a model is the item
 * `pk = <prefix><model>`, `sk = <id>`. A unique field also has a marker item,
 * written in the same transaction as the row, which is what makes the value
 * unique in the table and not only in a check made before the write.
 */
export function dynamodbAdapter({
  client,
  tableName,
  keyPrefix = '',
  indexes = {},
  debugLogs,
}: DynamoDBAdapterOptions) {
  const indexedFieldsByModel = { ...DEFAULT_INDEXES, ...indexes };

  return createAdapterFactory({
    config: {
      adapterId: 'dynamodb',
      adapterName: 'DynamoDB',
      usePlural: false,
      debugLogs: debugLogs ?? false,
      supportsJSON: true,
      supportsArrays: true,
      supportsBooleans: true,
      supportsDates: false,
      supportsNumericIds: false,
      transaction: false,
    },
    adapter: ({ schema, getDefaultModelName, getDefaultFieldName }): CustomAdapter => {
      refuseReservedNames(schema);

      const keyOf = (model: string, id: string) => rowKey({ keyPrefix, model, id });

      const partition = (model: string): string => keyOf(model, '').pk;

      const valuePartition = (model: string, field: string, value: string): string =>
        `${partition(model)}#${field}#${keyValue(value)}`;

      const defaultModelOf = ({ model, modelKey }: ModelTarget): string =>
        modelKey ?? getDefaultModelName(model);

      /** The stored name of a model's field, or undefined when the schema has no such field. */
      const storedFieldName = (target: ModelTarget, field: string): string | undefined => {
        const attributes = schema[defaultModelOf(target)]?.fields[field];
        return attributes === undefined ? undefined : (attributes.fieldName ?? field);
      };

      const indexedFields = (target: ModelTarget): { index: IndexName; field: string }[] =>
        INDEX_NAMES.flatMap((index) => {
          const defaultName = indexedFieldsByModel[defaultModelOf(target)]?.[index];
          const field =
            defaultName === undefined ? undefined : storedFieldName(target, defaultName);
          return field === undefined ? [] : [{ index, field }];
        });

      /** The stored fields of each unique constraint, declared on a field or on the model. */
      const uniqueConstraints = (target: ModelTarget): string[][] => {
        const table = schema[defaultModelOf(target)];
        const declared = [
          ...Object.entries(table?.fields ?? {}).flatMap(([field, { unique }]) =>
            unique === true ? [[field]] : [],
          ),
          ...(table?.indexes ?? []).flatMap(({ fields, unique }) =>
            unique === true ? [[...fields]] : [],
          ),
        ].map((fields) => fields.map((field) => storedFieldName(target, field) ?? field));
        return [...new Map(declared.map((fields) => [fields.join('+'), fields])).values()];
      };

      /** Keeps only the selected fields; `select` names them as the schema does. */
      const selectFields = (target: ModelTarget, row: Row, select: readonly string[] = []): Row => {
        if (select.length === 0) return row;
        const model = defaultModelOf(target);
        return Object.fromEntries(
          Object.entries(row).filter(([field]) =>
            select.includes(getDefaultFieldName({ model, field })),
          ),
        );
      };

      const expiryField = (target: ModelTarget): string | undefined =>
        EXPIRING_MODELS.includes(defaultModelOf(target))
          ? storedFieldName(target, 'expiresAt')
          : undefined;

      const ttlOf = (target: ModelTarget, row: Row): { ttl?: number } => {
        const field = expiryField(target);
        const ttl = field === undefined ? undefined : epochSeconds(row[field]);
        return ttl === undefined ? {} : { ttl };
      };

      const toItem = (target: ModelTarget, row: Row): Row => {
        const id = String(row['id']);
        const indexAttributes = indexedFields(target).flatMap(
          ({ index, field }): [string, string][] => {
            const value = row[field];
            return typeof value === 'string' && value !== ''
              ? [
                  [`${index}pk`, valuePartition(target.model, field, value)],
                  [`${index}sk`, id],
                ]
              : [];
          },
        );
        return {
          ...row,
          ...Object.fromEntries(indexAttributes),
          ...ttlOf(target, row),
          ...keyOf(target.model, id),
        };
      };

      const getItem = async (pk: string, sk: string): Promise<Row | undefined> => {
        const { Item } = await client.send(
          new GetCommand({ TableName: tableName, Key: { pk, sk }, ConsistentRead: true }),
        );
        return Item;
      };

      const getRow = async (model: string, id: string): Promise<Row | undefined> => {
        const { pk, sk } = keyOf(model, id);
        const item = await getItem(pk, sk);
        return item === undefined ? undefined : toRow(item);
      };

      const queryAll = async (input: Omit<QueryCommandInput, 'TableName'>): Promise<Row[]> => {
        const rows: Row[] = [];
        let startKey: Record<string, unknown> | undefined;
        do {
          const page = await client.send(
            new QueryCommand({ ...input, TableName: tableName, ExclusiveStartKey: startKey }),
          );
          rows.push(...(page.Items ?? []));
          startKey = page.LastEvaluatedKey;
        } while (startKey !== undefined);
        return rows;
      };

      const partitionRows = async (model: string): Promise<Row[]> => {
        const items = await queryAll({
          KeyConditionExpression: 'pk = :pk',
          ExpressionAttributeValues: { ':pk': partition(model) },
          ConsistentRead: true,
        });
        return items.map(toRow);
      };

      /**
       * Rows an index points at, read back from the table itself: an index
       * lags behind writes, so its copy of a row may be stale.
       */
      const indexedRows = async (
        model: string,
        index: IndexName,
        field: string,
        value: string,
      ): Promise<Row[]> => {
        const keys = await queryAll({
          IndexName: index,
          KeyConditionExpression: '#pk = :pk',
          ExpressionAttributeNames: { '#pk': `${index}pk` },
          ExpressionAttributeValues: { ':pk': valuePartition(model, field, value) },
          ProjectionExpression: 'sk',
        });
        const rows = await Promise.all(keys.map((key) => getRow(model, String(key['sk']))));
        return rows.filter((row) => row !== undefined);
      };

      /** The key of the marker a row holds for a constraint; none when a field is empty. */
      const markerKey = (model: string, fields: readonly string[], row: Row) => {
        const values = fields.map((field) => row[field]);
        if (values.some((value) => value == null)) return undefined;
        const value = values.length === 1 ? String(values[0]) : JSON.stringify(values);
        return { pk: valuePartition(model, fields.join('+'), value), sk: MARKER_SORT_KEY };
      };

      /**
       * The row that holds a unique value. The marker answers for every row this
       * adapter wrote, without the lag of an index; one written before markers
       * existed is found only through an index.
       */
      const uniqueRow = async (
        target: ModelTarget,
        field: string,
        value: string,
      ): Promise<Row[]> => {
        const key = markerKey(target.model, [field], { [field]: value });
        const marker = key === undefined ? undefined : await getItem(key.pk, key.sk);
        if (marker !== undefined) {
          const row = await getRow(target.model, String(marker['rowId']));
          return row === undefined ? [] : [row];
        }
        const indexed = indexedFields(target).find((candidate) => candidate.field === field);
        return indexed === undefined ? [] : indexedRows(target.model, indexed.index, field, value);
      };

      /**
       * The rows a where clause matches. An index may not have a row written a
       * moment ago: a read that finds nothing asks again for a short while, and
       * one that must miss no row (`complete`) reads the model's partition.
       */
      const findRows = async (
        target: ModelTarget,
        where: readonly CleanedWhere[],
        { complete = false }: { complete?: boolean } = {},
      ): Promise<Row[]> => {
        const { model } = target;
        const exact = where.some((clause) => clause.connector === 'OR')
          ? []
          : where.filter(isExactString);

        const id = exact.find((clause) => clause.field === 'id');
        if (id !== undefined) {
          const row = await getRow(model, id.value);
          return row !== undefined && matches(row, where) ? [row] : [];
        }

        const singleFields = uniqueConstraints(target).flatMap((fields) =>
          fields.length === 1 ? fields : [],
        );
        const unique = exact.find((clause) => singleFields.includes(clause.field));
        if (unique !== undefined) {
          const rows = await uniqueRow(target, unique.field, unique.value);
          return rows.filter((row) => matches(row, where));
        }

        const indexed = complete ? undefined : indexLookup(exact, indexedFields(target));
        if (indexed !== undefined) {
          for (const wait of [0, ...INDEX_RETRY_MS]) {
            if (wait > 0) await sleep(wait);
            const rows = await indexedRows(model, indexed.index, indexed.field, indexed.value);
            const found = rows.filter((row) => matches(row, where));
            if (found.length > 0) return found;
          }
          return [];
        }

        const rows = await partitionRows(model);
        return rows.filter((row) => matches(row, where));
      };

      /** Takes a unique value for a row. An expired marker is free: TTL deletes late. */
      const claimMarkers = (
        target: ModelTarget,
        row: Row,
        constraints: readonly string[][],
      ): WriteOperation[] =>
        constraints.flatMap((fields) => {
          const key = markerKey(target.model, fields, row);
          if (key === undefined) return [];
          const rowId = String(row['id']);
          return [
            {
              Put: {
                TableName: tableName,
                Item: { ...key, rowId, ...ttlOf(target, row) },
                ConditionExpression: 'attribute_not_exists(#pk) OR #rowId = :rowId OR #ttl < :now',
                ExpressionAttributeNames: { '#pk': 'pk', '#rowId': 'rowId', '#ttl': 'ttl' },
                ExpressionAttributeValues: {
                  ':rowId': rowId,
                  ':now': Math.floor(Date.now() / 1000),
                },
              },
            },
          ];
        });

      /**
       * Frees the unique values a row holds. A row written before markers
       * existed has none, and its value may since belong to another row.
       */
      const releaseMarkers = async (
        target: ModelTarget,
        row: Row,
        constraints: readonly string[][],
      ): Promise<WriteOperation[]> => {
        const rowId = String(row['id']);
        const operations = await Promise.all(
          constraints.map(async (fields): Promise<WriteOperation[]> => {
            const key = markerKey(target.model, fields, row);
            const marker = key === undefined ? undefined : await getItem(key.pk, key.sk);
            if (marker?.['rowId'] !== rowId) return [];
            return [
              {
                Delete: {
                  TableName: tableName,
                  Key: key,
                  ConditionExpression: '#rowId = :rowId',
                  ExpressionAttributeNames: { '#rowId': 'rowId' },
                  ExpressionAttributeValues: { ':rowId': rowId },
                },
              },
            ];
          }),
        );
        return operations.flat();
      };

      /**
       * Writes a row together with its markers. Even a row alone goes in a
       * transaction: the SDK gives each one a token, so a retry after a lost
       * answer does not find its own write and take it for another writer's.
       */
      const write = async (
        row: WriteOperation,
        markers: WriteOperation[],
      ): Promise<WriteResult> => {
        try {
          await client.send(new TransactWriteCommand({ TransactItems: [row, ...markers] }));
          return 'written';
        } catch (error) {
          const [rowCode, ...markerCodes] = cancellationCodes(error);
          const failed = markers.filter(
            (_, position) => markerCodes[position] === 'ConditionalCheckFailed',
          );
          if (rowCode === 'ConditionalCheckFailed') return 'changed';
          if (failed.some((marker) => marker.Put !== undefined)) return 'duplicate';
          if (failed.length > 0) return 'changed';
          if ([rowCode, ...markerCodes].includes('TransactionConflict')) return 'busy';
          throw error;
        }
      };

      const insert = async (target: ModelTarget, row: Row): Promise<void> => {
        if (typeof row['id'] !== 'string' || row['id'] === '') {
          throw new Error(
            `A row of ${target.model} has no id: DynamoDB generates none, so leave ids to Better Auth`,
          );
        }
        for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt += 1) {
          await backOff(attempt);
          const result = await write(
            {
              Put: {
                TableName: tableName,
                Item: toItem(target, row),
                ConditionExpression: 'attribute_not_exists(#pk)',
                ExpressionAttributeNames: { '#pk': 'pk' },
              },
            },
            claimMarkers(target, row, uniqueConstraints(target)),
          );
          if (result === 'written') return;
          if (result !== 'busy') throw new UniqueConstraintError(target.model);
        }
        throw gaveUp(target);
      };

      /**
       * Every field the row could hold: those it has, and those of the schema
       * another writer may have added since it was read.
       */
      const everyField = (target: ModelTarget, row: Row): string[] => {
        const schemaFields = Object.entries(schema[defaultModelOf(target)]?.fields ?? {}).map(
          ([field, attributes]) => attributes.fieldName ?? field,
        );
        return [...Object.keys(row), ...schemaFields];
      };

      /** Replaces a row, whole, only if it is still as it was read. */
      const replaceIfUnchanged = async (
        target: ModelTarget,
        before: Row,
        after: Row,
      ): Promise<boolean> => {
        const constraints = uniqueConstraints(target);
        const moved = constraints.filter(
          (fields) =>
            markerKey(target.model, fields, before)?.pk !==
            markerKey(target.model, fields, after)?.pk,
        );
        // A marker lives as long as its row, so a new expiry is written to all of them.
        const expiryChanged = ttlOf(target, before).ttl !== ttlOf(target, after).ttl;
        const result = await write(
          {
            Put: {
              TableName: tableName,
              Item: toItem(target, after),
              ...unchangedCondition(before, everyField(target, before)),
            },
          },
          [
            ...(await releaseMarkers(target, before, moved)),
            ...claimMarkers(target, after, expiryChanged ? constraints : moved),
          ],
        );
        if (result === 'duplicate') throw new UniqueConstraintError(target.model);
        return result === 'written';
      };

      const deleteIfUnchanged = async (target: ModelTarget, row: Row): Promise<boolean> => {
        const result = await write(
          {
            Delete: {
              TableName: tableName,
              Key: keyOf(target.model, String(row['id'])),
              ...unchangedCondition(row, everyField(target, row)),
            },
          },
          await releaseMarkers(target, row, uniqueConstraints(target)),
        );
        return result === 'written';
      };

      /**
       * Reads the first row a where clause matches and writes to it, retrying
       * when another writer got to the row in between. The write happens at
       * most once, which is what makes consumeOne and incrementOne atomic.
       */
      const writeFirstMatch = async (
        target: ModelTarget,
        where: readonly CleanedWhere[],
        writeRow: (row: Row) => Promise<Row | undefined>,
      ): Promise<Row | null> => {
        for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt += 1) {
          await backOff(attempt);
          const [row] = await findRows(target, where);
          if (row === undefined) return null;
          const written = await writeRow(row);
          if (written !== undefined) return written;
        }
        throw gaveUp(target);
      };

      /**
       * Writes to a row already read. When another writer changed it in
       * between, re-reads it and tries again while it still matches; a row
       * that is gone stays gone, and this returns undefined.
       */
      const writeRead = async (
        target: ModelTarget,
        where: readonly CleanedWhere[],
        row: Row,
        writeRow: (row: Row) => Promise<Row | undefined>,
      ): Promise<Row | undefined> => {
        let current: Row | undefined = row;
        for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt += 1) {
          await backOff(attempt);
          if (current === undefined || !matches(current, where)) return undefined;
          const written = await writeRow(current);
          if (written !== undefined) return written;
          current = await getRow(target.model, String(current['id']));
        }
        throw gaveUp(target);
      };

      const updateRow = (
        target: ModelTarget,
        where: readonly CleanedWhere[],
        row: Row,
        update: Row,
      ): Promise<Row | undefined> =>
        writeRead(target, where, row, async (current) => {
          const after = { ...current, ...update };
          return (await replaceIfUnchanged(target, current, after)) ? after : undefined;
        });

      const deleteRow = (
        target: ModelTarget,
        where: readonly CleanedWhere[],
        row: Row,
      ): Promise<Row | undefined> =>
        writeRead(target, where, row, async (current) =>
          (await deleteIfUnchanged(target, current)) ? current : undefined,
        );

      /**
       * An increment DynamoDB computes itself, so concurrent ones never collide.
       * Undefined when it has to be a guarded replacement instead: the item's
       * keys or markers depend on a changed field, a counter holds no number, or
       * the where clause has no equivalent condition.
       */
      const nativeIncrement = (
        target: ModelTarget,
        where: readonly CleanedWhere[],
        row: Row,
        increment: Record<string, number>,
        set: Row,
      ): UpdateCommand | undefined => {
        const condition = whereCondition(where);
        const derivedFrom = [
          ...indexedFields(target).map(({ field }) => field),
          ...uniqueConstraints(target).flat(),
          expiryField(target),
        ];
        const changed = [...Object.keys(increment), ...Object.keys(set)];
        const counters = Object.keys(increment);
        if (
          condition === undefined ||
          changed.length === 0 ||
          changed.some((field) => derivedFrom.includes(field)) ||
          counters.some((field) => field in set || !isCounter(row[field]))
        ) {
          return undefined;
        }
        const { clauses, names, values } = condition;
        const assignments = [
          ...Object.entries(increment).map(([field, delta], position) => {
            const key = `i${String(position)}`;
            names[`#${key}`] = field;
            values[`:${key}`] = delta;
            values[':zero'] = 0;
            return `#${key} = if_not_exists(#${key}, :zero) + :${key}`;
          }),
          ...Object.entries(set).map(([field, value], position) => {
            const key = `s${String(position)}`;
            names[`#${key}`] = field;
            values[`:${key}`] = value;
            return `#${key} = :${key}`;
          }),
        ];
        return new UpdateCommand({
          TableName: tableName,
          Key: keyOf(target.model, String(row['id'])),
          UpdateExpression: `SET ${assignments.join(', ')}`,
          ConditionExpression: clauses.join(' AND '),
          ExpressionAttributeNames: names,
          ExpressionAttributeValues: values,
          ReturnValues: 'ALL_NEW',
        });
      };

      return {
        create: async ({ model, modelKey, data }) => {
          await insert({ model, modelKey }, data);
          return data;
        },

        findOne: async <T>({
          model,
          modelKey,
          where,
          select,
        }: ModelTarget & { where: CleanedWhere[]; select?: string[] | undefined }) => {
          const target = { model, modelKey };
          const [row] = await findRows(target, where);
          return (row === undefined ? null : selectFields(target, row, select)) as T | null;
        },

        findMany: async <T>({
          model,
          modelKey,
          where = [],
          sortBy,
          limit,
          offset = 0,
          select,
        }: ModelTarget & {
          where?: CleanedWhere[] | undefined;
          select?: string[] | undefined;
          sortBy?: SortBy | undefined;
          limit: number;
          offset?: number | undefined;
        }) => {
          const target = { model, modelKey };
          const rows = sortRows(await findRows(target, where), sortBy);
          return rows
            .slice(offset, offset + limit)
            .map((row) => selectFields(target, row, select)) as T[];
        },

        count: async ({ model, modelKey, where = [] }) =>
          (await findRows({ model, modelKey }, where)).length,

        update: async <T>({
          model,
          modelKey,
          where,
          update,
        }: ModelTarget & { where: CleanedWhere[]; update: T }) => {
          if (where.length === 0) return null;
          const target = { model, modelKey };
          const [row] = await findRows(target, where);
          if (row === undefined) return null;
          return ((await updateRow(target, where, row, update as Row)) ?? null) as T | null;
        },

        updateMany: async ({ model, modelKey, where, update }) => {
          const target = { model, modelKey };
          const rows = await findRows(target, where, { complete: true });
          return countWritten(rows.map((row) => updateRow(target, where, row, update)));
        },

        delete: async ({ model, modelKey, where }) => {
          if (where.length === 0) return;
          const target = { model, modelKey };
          const rows = await findRows(target, where);
          await Promise.all(rows.map((row) => deleteRow(target, where, row)));
        },

        deleteMany: async ({ model, modelKey, where }) => {
          const target = { model, modelKey };
          const rows = await findRows(target, where, { complete: true });
          return countWritten(rows.map((row) => deleteRow(target, where, row)));
        },

        consumeOne: async <T>({
          model,
          modelKey,
          where,
        }: ModelTarget & { where: CleanedWhere[] }) => {
          const target = { model, modelKey };
          const consumed = await writeFirstMatch(target, where, async (row) =>
            (await deleteIfUnchanged(target, row)) ? row : undefined,
          );
          return consumed as T | null;
        },

        incrementOne: async <T>({
          model,
          modelKey,
          where,
          increment,
          set = {},
        }: ModelTarget & {
          where: CleanedWhere[];
          increment: Record<string, number>;
          set?: Record<string, unknown> | undefined;
        }) => {
          const target = { model, modelKey };
          const assigned = Object.fromEntries(
            Object.entries(set).filter(([, value]) => value !== undefined),
          );
          const incremented = await writeFirstMatch(target, where, async (row) => {
            const native = nativeIncrement(target, where, row, increment, assigned);
            if (native !== undefined) return updateUnlessConditionFails(client, native);
            const after = { ...row, ...addTo(row, increment), ...assigned };
            return (await replaceIfUnchanged(target, row, after)) ? after : undefined;
          });
          return incremented as T | null;
        },
      };
    },
  });
}

function toRow(item: Row): Row {
  return Object.fromEntries(
    Object.entries(item).filter(([name]) => !STORAGE_ATTRIBUTES.includes(name)),
  );
}

function isExactString(clause: CleanedWhere): clause is CleanedWhere & { value: string } {
  return (
    clause.operator === 'eq' && clause.mode !== 'insensitive' && typeof clause.value === 'string'
  );
}

/** The index that serves one of the exact clauses, if any. */
function indexLookup(
  exact: readonly (CleanedWhere & { value: string })[],
  indexed: readonly { index: IndexName; field: string }[],
): { index: IndexName; field: string; value: string } | undefined {
  for (const { field, value } of exact) {
    const match = indexed.find((candidate) => candidate.field === field);
    if (match !== undefined && value !== '') return { ...match, value };
  }
  return undefined;
}

/** A field stored under one of the adapter's own attributes would be lost. */
function refuseReservedNames(schema: BetterAuthDBSchema): void {
  for (const [model, { fields }] of Object.entries(schema)) {
    for (const [field, { fieldName = field }] of Object.entries(fields)) {
      if (STORAGE_ATTRIBUTES.includes(fieldName)) {
        throw new Error(
          `The field ${field} of ${model} is stored as "${fieldName}", which the DynamoDB adapter uses itself; give it another \`fieldName\``,
        );
      }
    }
  }
}

/** A counter that is absent starts at zero; DynamoDB cannot add to a stored null. */
function isCounter(value: unknown): boolean {
  return value === undefined || typeof value === 'number';
}

function addTo(row: Row, increment: Record<string, number>): Row {
  return Object.fromEntries(
    Object.entries(increment).map(([field, delta]) => {
      const current = row[field];
      return [field, (typeof current === 'number' ? current : 0) + delta];
    }),
  );
}

async function updateUnlessConditionFails(
  client: DynamoDBDocumentClient,
  command: UpdateCommand,
): Promise<Row | undefined> {
  try {
    const { Attributes } = await client.send(command);
    return toRow(Attributes ?? {});
  } catch (error) {
    if (
      error instanceof Error &&
      ['ConditionalCheckFailedException', 'TransactionConflictException'].includes(error.name)
    ) {
      return undefined;
    }
    throw error;
  }
}

async function countWritten(writes: Promise<Row | undefined>[]): Promise<number> {
  return (await Promise.all(writes)).filter((row) => row !== undefined).length;
}

/** Why each operation of a cancelled transaction failed; any other error is thrown again. */
function cancellationCodes(error: unknown): (string | undefined)[] {
  if (!(error instanceof Error) || error.name !== 'TransactionCanceledException') throw error;
  const { CancellationReasons = [] } = error as { CancellationReasons?: { Code?: string }[] };
  return CancellationReasons.map(({ Code }) => Code);
}

/** Waits a random time before a retry, longer after each one, so that writers spread out. */
async function backOff(attempt: number): Promise<void> {
  if (attempt === 0) return;
  await sleep(Math.random() * Math.min(MAX_BACKOFF_MS, 5 * 2 ** attempt));
}

function gaveUp({ model }: ModelTarget): Error {
  return new Error(`Gave up writing to ${model} after repeated concurrent changes`);
}

/** DynamoDB's TTL wants seconds since the epoch; rows keep their dates as ISO strings. */
function epochSeconds(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) ? Math.floor(milliseconds / 1000) : undefined;
}
