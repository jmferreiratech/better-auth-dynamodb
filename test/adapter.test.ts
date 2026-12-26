import {
  type DynamoDBDocumentClient,
  PutCommand,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb';
import { betterAuth, type BetterAuthOptions } from 'better-auth';
import { phoneNumber } from 'better-auth/plugins';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { dynamodbAdapter, rowKey, UniqueConstraintError } from '../src/index.ts';
import { createTestTable, type TestTable } from './support/table.ts';

let table: TestTable;

beforeEach(async () => {
  table = await createTestTable();
});

afterEach(async () => {
  await table.drop();
});

const OPTIONS: BetterAuthOptions = {
  rateLimit: { storage: 'database' },
  user: { additionalFields: { disabled: { type: 'boolean', required: false, input: false } } },
};

function createAdapter(options: Partial<Parameters<typeof dynamodbAdapter>[0]> = {}) {
  return dynamodbAdapter({ client: table.client, tableName: table.tableName, ...options })(OPTIONS);
}

type Adapter = ReturnType<typeof createAdapter>;

const byId = (id: string) => [{ field: 'id', value: id }];
const byEmail = (value: string) => [{ field: 'email', value }];

const createUser = (adapter: Adapter, email: string) =>
  adapter.create<Record<string, unknown>, { id: string; email: string }>({
    model: 'user',
    data: { name: 'Ada', email, emailVerified: false },
  });

const createSession = (adapter: Adapter) =>
  adapter.create<Record<string, unknown>, { id: string }>({
    model: 'session',
    data: { token: 'a-token', userId: 'a-user', expiresAt: new Date(Date.now() + 60_000) },
  });

/** Runs something once, right before the client's first write of a row. */
function beforeFirstWrite(client: DynamoDBDocumentClient, run: () => Promise<unknown>): void {
  let pending = true;
  client.middlewareStack.add(
    (next, context) => async (args) => {
      if (pending && /^(Put|Delete|TransactWrite)/.test(String(context['commandName']))) {
        pending = false;
        await run();
      }
      return next(args);
    },
    { step: 'initialize' },
  );
}

describe('unique fields', () => {
  it('lets only one of several concurrent creates take an email', async () => {
    const adapter = createAdapter();

    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () => createUser(adapter, 'ada@example.com')),
    );

    const refused = results.filter((result) => result.status === 'rejected');
    expect(refused).toHaveLength(4);
    expect(refused.every(({ reason }) => reason instanceof UniqueConstraintError)).toBe(true);
    expect(await adapter.count({ model: 'user', where: byEmail('ada@example.com') })).toBe(1);
  });

  it('refuses to change an email to one another user has', async () => {
    const adapter = createAdapter();
    const ada = await createUser(adapter, 'ada@example.com');
    await createUser(adapter, 'grace@example.com');

    const update = adapter.update({
      model: 'user',
      where: byId(ada.id),
      update: { email: 'grace@example.com' },
    });

    await expect(update).rejects.toBeInstanceOf(UniqueConstraintError);
    expect(await adapter.findOne({ model: 'user', where: byId(ada.id) })).toMatchObject({
      email: 'ada@example.com',
    });
  });

  it('frees the old email when a user changes it', async () => {
    const adapter = createAdapter();
    const ada = await createUser(adapter, 'ada@example.com');

    await adapter.update({
      model: 'user',
      where: byId(ada.id),
      update: { email: 'lovelace@example.com' },
    });

    await expect(createUser(adapter, 'ada@example.com')).resolves.toBeDefined();
    await expect(createUser(adapter, 'lovelace@example.com')).rejects.toBeInstanceOf(
      UniqueConstraintError,
    );
  });

  it('frees the email of a deleted user and leaves nothing behind', async () => {
    const adapter = createAdapter();
    const ada = await createUser(adapter, 'ada@example.com');

    await adapter.delete({ model: 'user', where: byId(ada.id) });

    expect(await table.items()).toEqual([]);
    await expect(createUser(adapter, 'ada@example.com')).resolves.toBeDefined();
  });

  it('updates and deletes a row stored before markers existed', async () => {
    const adapter = createAdapter();
    const row = { id: 'old', name: 'Old', email: 'old@example.com', emailVerified: false };
    await table.client.send(
      new PutCommand({ TableName: table.tableName, Item: { ...row, pk: 'user', sk: 'old' } }),
    );

    await adapter.update({
      model: 'user',
      where: byId('old'),
      update: { email: 'new@example.com' },
    });

    await expect(createUser(adapter, 'new@example.com')).rejects.toBeInstanceOf(
      UniqueConstraintError,
    );
    expect(await adapter.deleteMany({ model: 'user', where: byId('old') })).toBe(1);
    expect(await table.items()).toEqual([]);
  });

  it('lets only one of two concurrent sign-ups create the account', async () => {
    const auth = betterAuth({
      baseURL: 'http://localhost:3000',
      secret: 'test-secret-test-secret-test-secret',
      database: dynamodbAdapter({ client: table.client, tableName: table.tableName }),
      emailAndPassword: { enabled: true },
    });
    const signUp = () =>
      auth.api.signUpEmail({
        body: { name: 'Ada', email: 'ada@example.com', password: 'a-long-password' },
      });

    const results = await Promise.allSettled([signUp(), signUp()]);

    expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
    const users = (await table.items()).filter(({ pk }) => pk === 'user');
    expect(users).toHaveLength(1);
  });
});

describe('concurrent changes', () => {
  it('does not bring back a row deleted during an update', async () => {
    const adapter = createAdapter();
    const session = await createSession(adapter);
    beforeFirstWrite(table.client, () =>
      adapter.delete({ model: 'session', where: byId(session.id) }),
    );

    const updated = await adapter.update({
      model: 'session',
      where: byId(session.id),
      update: { userAgent: 'late' },
    });

    expect(updated).toBeNull();
    expect(await adapter.findOne({ model: 'session', where: byId(session.id) })).toBeNull();
  });

  it('keeps both of two concurrent updates to different fields', async () => {
    const adapter = createAdapter();
    const ada = await createUser(adapter, 'ada@example.com');
    const where = byId(ada.id);

    await Promise.all([
      adapter.update({ model: 'user', where, update: { name: 'Ada Lovelace' } }),
      adapter.update({ model: 'user', where, update: { image: 'ada.png' } }),
    ]);

    expect(await adapter.findOne({ model: 'user', where })).toMatchObject({
      name: 'Ada Lovelace',
      image: 'ada.png',
    });
  });

  it('counts a deleted row only for the call that deleted it', async () => {
    const adapter = createAdapter();
    const session = await createSession(adapter);
    const where = byId(session.id);

    const counts = await Promise.all([
      adapter.deleteMany({ model: 'session', where }),
      adapter.deleteMany({ model: 'session', where }),
    ]);

    expect(counts.sort()).toEqual([0, 1]);
  });

  it('gives a consumed row to only one caller', async () => {
    const adapter = createAdapter();
    await adapter.create({
      model: 'verification',
      data: { identifier: 'otp', value: '123456', expiresAt: new Date(Date.now() + 60_000) },
    });
    const where = [{ field: 'identifier', value: 'otp' }];

    const results = await Promise.all(
      Array.from({ length: 5 }, () => adapter.consumeOne({ model: 'verification', where })),
    );

    expect(results.filter((row) => row !== null)).toHaveLength(1);
  });
});

describe('counters', () => {
  const where = [{ field: 'key', value: 'ip/sign-in' }];
  const createCounter = (adapter: Adapter) =>
    adapter.create({ model: 'rateLimit', data: { key: 'ip/sign-in', count: 0, lastRequest: 1 } });

  it('loses none of many concurrent increments', async () => {
    const adapter = createAdapter();
    await createCounter(adapter);

    await Promise.all(
      Array.from({ length: 50 }, () =>
        adapter.incrementOne({ model: 'rateLimit', where, increment: { count: 1 } }),
      ),
    );

    expect(await adapter.findOne({ model: 'rateLimit', where })).toMatchObject({ count: 50 });
  });

  it('stops at the limit in the where clause', async () => {
    const adapter = createAdapter();
    await createCounter(adapter);
    const belowLimit = [...where, { field: 'count', operator: 'lt' as const, value: 3 }];

    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        adapter.incrementOne({ model: 'rateLimit', where: belowLimit, increment: { count: 1 } }),
      ),
    );

    expect(results.filter((row) => row !== null)).toHaveLength(3);
    expect(await adapter.findOne({ model: 'rateLimit', where })).toMatchObject({ count: 3 });
  });

  it('sets fields in the same step as the increment', async () => {
    const adapter = createAdapter();
    await createCounter(adapter);

    const row = await adapter.incrementOne({
      model: 'rateLimit',
      where,
      increment: { count: 2 },
      set: { lastRequest: 99 },
    });

    expect(row).toMatchObject({ key: 'ip/sign-in', count: 2, lastRequest: 99 });
  });
});

describe('storage', () => {
  it('puts the prefix before every partition key', async () => {
    const adapter = createAdapter({ keyPrefix: 'AUTH#' });

    const ada = await createUser(adapter, 'ada@example.com');

    expect(await table.items()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          pk: 'AUTH#user',
          sk: ada.id,
          gsi1pk: 'AUTH#user#email#ada@example.com',
        }),
        { pk: 'AUTH#user#email#ada@example.com', sk: 'unique', rowId: ada.id },
      ]),
    );
  });

  it("keeps an application's own change to a user, made during an update", async () => {
    const adapter = createAdapter({ keyPrefix: 'AUTH#' });
    const ada = await createUser(adapter, 'ada@example.com');
    beforeFirstWrite(table.client, () =>
      table.client.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Update: {
                TableName: table.tableName,
                Key: rowKey({ keyPrefix: 'AUTH#', model: 'user', id: ada.id }),
                UpdateExpression: 'SET #disabled = :disabled',
                ConditionExpression: 'attribute_exists(pk)',
                ExpressionAttributeNames: { '#disabled': 'disabled' },
                ExpressionAttributeValues: { ':disabled': true },
              },
            },
            { Put: { TableName: table.tableName, Item: { pk: 'AUDIT', sk: '1' } } },
          ],
        }),
      ),
    );

    await adapter.update({ model: 'user', where: byId(ada.id), update: { name: 'Ada L.' } });

    expect(await table.items()).toContainEqual(
      expect.objectContaining({ pk: 'AUTH#user', name: 'Ada L.', disabled: true }),
    );
  });

  it('looks up a field named in the indexes option', async () => {
    const options: BetterAuthOptions = { plugins: [phoneNumber()] };
    const adapter = dynamodbAdapter({
      client: table.client,
      tableName: table.tableName,
      indexes: { user: { gsi1: 'email', gsi2: 'phoneNumber' } },
    })(options);

    await adapter.create({
      model: 'user',
      data: { name: 'Ada', email: 'a@example.com', emailVerified: false, phoneNumber: '+5511' },
    });

    expect(await table.items()).toContainEqual(
      expect.objectContaining({ pk: 'user', gsi2pk: 'user#phoneNumber#+5511' }),
    );
    const where = [{ field: 'phoneNumber', value: '+5511' }];
    expect(await adapter.findOne({ model: 'user', where })).toMatchObject({ name: 'Ada' });
  });

  it('stamps a row that expires with a TTL in seconds', async () => {
    const adapter = createAdapter();

    await createSession(adapter);

    const [item] = await table.items();
    expect(Math.abs(Number(item?.['ttl']) - Date.now() / 1000 - 60)).toBeLessThan(5);
  });
});
