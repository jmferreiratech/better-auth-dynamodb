import { apiKey } from '@better-auth/api-key';
import {
  authFlowTestSuite,
  caseInsensitiveTestSuite,
  joinsTestSuite,
  normalTestSuite,
  testAdapter,
} from '@better-auth/test-utils/adapter';
import { afterAll, expect, it } from 'vitest';
import { dynamodbAdapter } from '../src/index.ts';
import { createTestTable } from './support/table.ts';

const table = await createTestTable();
const { client, tableName } = table;

const sent: string[] = [];
client.middlewareStack.add(
  (next, context) => (args) => {
    sent.push(String(context['commandName']));
    return next(args);
  },
  { step: 'initialize' },
);

afterAll(() => table.drop());

// Better Auth's own adapter suites, with the API key plugin's model in the schema.
// Left out: numberIdTestSuite and uuidTestSuite (ids here are Better Auth's
// generated strings) and transactionsTestSuite (DynamoDB has no interactive
// transactions, so the adapter declares `transaction: false`).
const { execute } = await testAdapter({
  adapter: () => dynamodbAdapter({ client, tableName }),
  runMigrations: () => undefined,
  overrideBetterAuthOptions: () => ({ plugins: [apiKey()] }),
  tests: [normalTestSuite(), authFlowTestSuite(), caseInsensitiveTestSuite(), joinsTestSuite()],
});
execute();

it('never scans the table', () => {
  expect(sent).toContain('QueryCommand');
  expect(sent).not.toContain('ScanCommand');
});
