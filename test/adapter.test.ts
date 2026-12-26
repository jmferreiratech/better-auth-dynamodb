import { apiKey } from '@better-auth/api-key';
import {
  type DynamoDBDocumentClient,
  PutCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { betterAuth, type BetterAuthOptions } from 'better-auth';
import { deviceAuthorization, organization, phoneNumber } from 'better-auth/plugins';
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

function createAdapter(
  options: Partial<Parameters<typeof dynamodbAdapter>[0]> = {},
  authOptions: BetterAuthOptions = OPTIONS,
) {
  return dynamodbAdapter({ client: table.client, tableName: table.tableName, ...options })(
    authOptions,
  );
}

function createAuth(options: BetterAuthOptions = {}) {
  return betterAuth({
    baseURL: 'http://localhost:3000',
    secret: 'test-secret-test-secret-test-secret',
    database: dynamodbAdapter({ client: table.client, tableName: table.tableName }),
    emailAndPassword: { enabled: true },
    ...options,
  });
}

type Adapter = ReturnType<typeof createAdapter>;

const byId = (id: string) => [{ field: 'id', value: id }];
const byEmail = (value: string) => [{ field: 'email', value }];

const createUser = (adapter: Adapter, email: string) =>
  adapter.create<Record<string, unknown>, { id: string; email: string }>({
    model: 'user',
    data: { name: 'Ada', email, emailVerified: false },
  });

const createSession = (
  adapter: Adapter,
  expiresAt = new Date(Date.now() + 60_000),
  token = 'a-token',
) =>
  adapter.create<Record<string, unknown>, { id: string }>({
    model: 'session',
    data: { token, userId: 'a-user', expiresAt },
  });

interface Sent {
  readonly command: string;
  readonly input: Record<string, unknown>;
}

/** Records what the client reads and counts the rows it gets back. */
function countRowsRead(client: DynamoDBDocumentClient): { rows: number; sent: Sent[] } {
  const reads = { rows: 0, sent: [] as Sent[] };
  client.middlewareStack.add(
    (next, context) => async (args) => {
      const result = await next(args);
      const output = result.output as { Item?: unknown; ScannedCount?: number };
      reads.sent.push({
        command: String(context['commandName']),
        input: args.input as Record<string, unknown>,
      });
      reads.rows += output.ScannedCount ?? (output.Item === undefined ? 0 : 1);
      return result;
    },
    { step: 'initialize' },
  );
  return reads;
}

/** Hides from an index the rows it "has not received yet", as a real one does for a moment. */
function delayIndex(client: DynamoDBDocumentClient, hidden: () => readonly string[]): void {
  client.middlewareStack.add(
    (next) => async (args) => {
      const result = await next(args);
      const output = result.output as { Items?: Record<string, unknown>[] };
      if ('IndexName' in args.input && output.Items !== undefined) {
        output.Items = output.Items.filter(({ sk }) => !hidden().includes(String(sk)));
      }
      return result;
    },
    { step: 'initialize' },
  );
}

/** Loses the answer to the first write that succeeds, so the SDK sends it again. */
function loseFirstAnswer(client: DynamoDBDocumentClient): { lost: boolean } {
  const state = { lost: false };
  client.middlewareStack.add(
    (next, context) => async (args) => {
      const result = await next(args);
      if (!state.lost && /^(Put|Delete|TransactWrite)/.test(String(context['commandName']))) {
        state.lost = true;
        throw Object.assign(new Error('The connection was closed'), { name: 'TimeoutError' });
      }
      return result;
    },
    { step: 'deserialize', priority: 'high' },
  );
  return state;
}

/** Runs something once, right before the client's first write of a row. */
function beforeFirstWrite(
  client: DynamoDBDocumentClient,
  run: () => Promise<unknown>,
): { ran: boolean } {
  const state = { ran: false };
  client.middlewareStack.add(
    (next, context) => async (args) => {
      if (!state.ran && /^(Put|Update|Delete|TransactWrite)/.test(String(context['commandName']))) {
        state.ran = true;
        await run();
      }
      return next(args);
    },
    { step: 'initialize' },
  );
  return state;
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
    const auth = createAuth();
    const signUp = () =>
      auth.api.signUpEmail({
        body: { name: 'Ada', email: 'ada@example.com', password: 'a-long-password' },
      });

    const results = await Promise.allSettled([signUp(), signUp()]);

    expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
    const users = (await table.items()).filter(({ pk }) => pk === 'user');
    expect(users).toHaveLength(1);
  });

  it('enforces a unique index declared on the model', async () => {
    const adapter = createAdapter({}, { plugins: [deviceAuthorization()] });
    const createCode = (deviceCode: string) =>
      adapter.create({
        model: 'deviceCode',
        data: {
          deviceCode,
          userCode: 'ABCD-EFGH',
          expiresAt: new Date(Date.now() + 60_000),
          status: 'pending',
        },
      });
    await createCode('first');

    await expect(createCode('second')).rejects.toBeInstanceOf(UniqueConstraintError);
  });

  it('keeps a unique value taken for as long as the row lives', async () => {
    const adapter = createAdapter();
    const session = await createSession(adapter, new Date(Date.now() - 1000));

    await adapter.update({
      model: 'session',
      where: byId(session.id),
      update: { expiresAt: new Date(Date.now() + 60_000) },
    });

    await expect(createSession(adapter)).rejects.toBeInstanceOf(UniqueConstraintError);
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

  it('keeps an api key disabled while its first use is being counted', async () => {
    const auth = betterAuth({
      baseURL: 'http://localhost:3000',
      secret: 'test-secret-test-secret-test-secret',
      database: dynamodbAdapter({ client: table.client, tableName: table.tableName }),
      emailAndPassword: { enabled: true },
      plugins: [apiKey()],
    });
    const { user } = await auth.api.signUpEmail({
      body: { name: 'Ada', email: 'ada@example.com', password: 'a-long-password' },
    });
    const { id, key } = await auth.api.createApiKey({ body: { userId: user.id } });
    const disabled = beforeFirstWrite(table.client, () =>
      auth.api.updateApiKey({ body: { keyId: id, userId: user.id, enabled: false } }),
    );

    await auth.api.verifyApiKey({ body: { key } });

    expect(disabled.ran).toBe(true);
    expect((await auth.api.verifyApiKey({ body: { key } })).valid).toBe(false);
  });

  it('keeps a change the application makes during a guarded increment', async () => {
    const adapter = createAdapter();
    const ada = await createUser(adapter, 'ada@example.com');
    const where = byId(ada.id);
    const other = beforeFirstWrite(table.client, () =>
      table.client.send(
        new UpdateCommand({
          TableName: table.tableName,
          Key: rowKey({ model: 'user', id: ada.id }),
          UpdateExpression: 'SET disabled = :disabled',
          ExpressionAttributeValues: { ':disabled': true },
        }),
      ),
    );

    await adapter.incrementOne({
      model: 'user',
      where: [...where, { field: 'name', operator: 'ne', value: 'Grace' }],
      increment: {},
      set: { image: 'ada.png' },
    });

    expect(other.ran).toBe(true);
    expect(await adapter.findOne({ model: 'user', where })).toMatchObject({
      image: 'ada.png',
      disabled: true,
    });
  });

  it('ends every session of a user, even one the index does not have yet', async () => {
    const adapter = createAdapter();
    await createSession(adapter);
    const newest = await createSession(adapter, undefined, 'newest-token');
    delayIndex(table.client, () => [newest.id]);
    const where = [{ field: 'userId', value: 'a-user' }];

    expect(await adapter.deleteMany({ model: 'session', where })).toBe(2);

    expect(await table.items()).toEqual([]);
  });

  it('succeeds when the answer to a create is lost and the SDK repeats it', async () => {
    const adapter = createAdapter();
    const answer = loseFirstAnswer(table.client);

    await adapter.create({
      model: 'verification',
      data: { identifier: 'otp', value: '123456', expiresAt: new Date(Date.now() + 60_000) },
    });

    expect(answer.lost).toBe(true);
    expect(await adapter.count({ model: 'verification' })).toBe(1);
  });

  it('returns the consumed row when the answer is lost and the SDK repeats it', async () => {
    const adapter = createAdapter();
    await adapter.create({
      model: 'verification',
      data: { identifier: 'otp', value: '123456', expiresAt: new Date(Date.now() + 60_000) },
    });
    const answer = loseFirstAnswer(table.client);

    const consumed = await adapter.consumeOne({
      model: 'verification',
      where: [{ field: 'identifier', value: 'otp' }],
    });

    expect(answer.lost).toBe(true);
    expect(consumed).toMatchObject({ value: '123456' });
  });
});

describe('lookups', () => {
  const emails = Array.from({ length: 30 }, (_, position) => `user${String(position)}@example.com`);

  it('reads no other row when a unique value does not exist', async () => {
    const adapter = createAdapter();
    await Promise.all(emails.map((email) => createUser(adapter, email)));
    const reads = countRowsRead(table.client);

    const found = await adapter.findOne({ model: 'user', where: byEmail('nobody@example.com') });

    expect(found).toBeNull();
    expect(reads.rows).toBe(0);
  });

  it('reads no other row when an indexed value does not exist', async () => {
    const adapter = createAdapter();
    await Promise.all(emails.map((token) => createSession(adapter, undefined, token)));
    const reads = countRowsRead(table.client);

    const found = await adapter.findMany({
      model: 'session',
      where: [{ field: 'userId', value: 'nobody' }],
    });

    expect(found).toEqual([]);
    expect(reads.rows).toBe(0);
  });

  it('reads only the row when the id comes with other clauses', async () => {
    const adapter = createAdapter();
    const [ada] = await Promise.all(emails.map((email) => createUser(adapter, email)));
    const reads = countRowsRead(table.client);

    await adapter.findOne({
      model: 'user',
      where: [...byId(ada?.id ?? ''), { field: 'name', operator: 'ne', value: 'Grace' }],
    });

    expect(reads.rows).toBe(1);
  });

  it('reads no other user or counter for a sign-in with an unknown email', async () => {
    const auth = createAuth({ rateLimit: { enabled: true, storage: 'database' } });
    const adapter = createAdapter();
    await Promise.all(emails.map((email) => createUser(adapter, email)));
    await Promise.all(
      emails.map((key) =>
        adapter.create({ model: 'rateLimit', data: { key, count: 1, lastRequest: Date.now() } }),
      ),
    );
    const reads = countRowsRead(table.client);

    const response = await auth.handler(
      new Request('http://localhost:3000/api/auth/sign-in/email', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
          'x-forwarded-for': '203.0.113.7',
        },
        body: JSON.stringify({ email: 'nobody@example.com', password: 'a-long-password' }),
      }),
    );

    expect(response.status).toBe(401);
    expect(reads.sent.length).toBeGreaterThan(0);
    expect(reads.rows).toBe(0);
  });

  it('finds a session by its token before the index has it', async () => {
    const adapter = createAdapter();
    const session = await createSession(adapter);
    delayIndex(table.client, () => [session.id]);

    const found = await adapter.findOne({
      model: 'session',
      where: [{ field: 'token', value: 'a-token' }],
    });

    expect(found).toMatchObject({ id: session.id });
  });

  it('waits for an index that has not received a row yet', async () => {
    const adapter = createAdapter();
    const session = await createSession(adapter);
    const visibleAt = Date.now() + 80;
    delayIndex(table.client, () => (Date.now() < visibleAt ? [session.id] : []));

    const found = await adapter.findMany({
      model: 'session',
      where: [{ field: 'userId', value: 'a-user' }],
    });

    expect(found).toHaveLength(1);
  });

  it('finds a row stored before markers existed through its index', async () => {
    const adapter = createAdapter();
    await table.client.send(
      new PutCommand({
        TableName: table.tableName,
        Item: {
          id: 'old',
          name: 'Old',
          email: 'old@example.com',
          pk: 'user',
          sk: 'old',
          gsi1pk: 'user#email#old@example.com',
          gsi1sk: 'old',
        },
      }),
    );

    const found = await adapter.findOne({ model: 'user', where: byEmail('old@example.com') });

    expect(found).toMatchObject({ id: 'old' });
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

    const item = (await table.items()).find(({ pk }) => pk === 'session');
    expect(Math.abs(Number(item?.['ttl']) - Date.now() / 1000 - 60)).toBeLessThan(5);
  });

  it('sets no TTL on a model whose expired rows still matter', async () => {
    const adapter = createAdapter({}, { plugins: [organization()] });

    await adapter.create({
      model: 'invitation',
      data: {
        email: 'ada@example.com',
        organizationId: 'an-organization',
        inviterId: 'a-user',
        status: 'accepted',
        expiresAt: new Date(Date.now() + 60_000),
      },
    });

    const [item] = await table.items();
    expect(item).toMatchObject({ pk: 'invitation' });
    expect(item).not.toHaveProperty('ttl');
  });

  it('updates a row with a hundred fields', async () => {
    const names = Array.from({ length: 100 }, (_, position) => `extra${String(position)}`);
    const adapter = createAdapter(
      {},
      {
        user: {
          additionalFields: Object.fromEntries(
            names.map((name) => [name, { type: 'string', required: false }]),
          ),
        },
      },
    );
    const ada = await createUser(adapter, 'ada@example.com');

    const updated = await adapter.update({
      model: 'user',
      where: byId(ada.id),
      update: { extra99: 'last' },
    });

    expect(updated).toMatchObject({ extra99: 'last' });
  });

  it('stores and finds a unique value longer than a DynamoDB key', async () => {
    const adapter = createAdapter();
    const key = `203.0.113.7|/${'a'.repeat(3000)}`;

    await adapter.create({ model: 'rateLimit', data: { key, count: 1, lastRequest: 1 } });

    const where = [{ field: 'key', value: key }];
    expect(await adapter.findOne({ model: 'rateLimit', where })).toMatchObject({ key });
  });

  it("refuses a schema with a field stored under one of the adapter's own names", () => {
    const options: BetterAuthOptions = {
      user: { additionalFields: { lifetime: { type: 'number', fieldName: 'ttl' } } },
    };

    expect(() => createAdapter({}, options)).toThrow('stored as "ttl"');
  });

  it('refuses a row without an id', async () => {
    const adapter = createAdapter({}, { advanced: { database: { generateId: false } } });

    await expect(createUser(adapter, 'ada@example.com')).rejects.toThrow('has no id');
  });
});
