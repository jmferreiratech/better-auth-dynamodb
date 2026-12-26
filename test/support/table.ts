import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, ScanCommand } from '@aws-sdk/lib-dynamodb';
import { randomUUID } from 'node:crypto';

const INDEXES = ['gsi1', 'gsi2'];

export interface TestTable {
  readonly tableName: string;
  readonly client: DynamoDBDocumentClient;
  /** Every item as stored, markers included. */
  readonly items: () => Promise<Record<string, unknown>[]>;
  readonly drop: () => Promise<void>;
}

/** A fresh, empty table with the keys and indexes the adapter needs. */
export async function createTestTable(): Promise<TestTable> {
  const dynamodb = new DynamoDBClient({});
  const tableName = `test-${randomUUID()}`;
  const keys = ['pk', 'sk', ...INDEXES.flatMap((index) => [`${index}pk`, `${index}sk`])];
  try {
    await dynamodb.send(
      new CreateTableCommand({
        TableName: tableName,
        BillingMode: 'PAY_PER_REQUEST',
        AttributeDefinitions: keys.map((name) => ({ AttributeName: name, AttributeType: 'S' })),
        KeySchema: [
          { AttributeName: 'pk', KeyType: 'HASH' },
          { AttributeName: 'sk', KeyType: 'RANGE' },
        ],
        GlobalSecondaryIndexes: INDEXES.map((index) => ({
          IndexName: index,
          KeySchema: [
            { AttributeName: `${index}pk`, KeyType: 'HASH' },
            { AttributeName: `${index}sk`, KeyType: 'RANGE' },
          ],
          Projection: { ProjectionType: 'KEYS_ONLY' },
        })),
      }),
    );
  } catch (error) {
    throw new Error('Could not reach DynamoDB; start it with `docker compose up -d`', {
      cause: error,
    });
  }
  const client = DynamoDBDocumentClient.from(dynamodb, {
    marshallOptions: { removeUndefinedValues: true },
  });
  return {
    tableName,
    client,
    items: async () => (await client.send(new ScanCommand({ TableName: tableName }))).Items ?? [],
    drop: async () => {
      await dynamodb.send(new DeleteTableCommand({ TableName: tableName }));
    },
  };
}
