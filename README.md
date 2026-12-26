# better-auth-dynamodb

A DynamoDB adapter for [Better Auth](https://better-auth.com).

- **One table, two indexes.** It can be a table of its own or one shared with other data.
- **Never scans.** A lookup by `id`, by a unique field or by an indexed field reads only the rows it
  finds, and none when there is no match. Any other query reads the partition of its model and
  filters in memory.
- **Unique fields are unique in the table.** Of two concurrent sign-ups with the same email, one fails.
- **Safe under concurrency.** An update never brings back a row deleted in the meantime, a one-time
  code is consumed once, and counters are incremented by DynamoDB itself.
- **Tested with Better Auth's own adapter suites**, against an emulated DynamoDB.

## Install

Each release has the built package attached, so no registry account or token is needed:

```sh
pnpm add https://github.com/jmferreiratech/better-auth-dynamodb/releases/download/v0.1.0/better-auth-dynamodb.tgz
```

It needs `better-auth` 1.7.23 or later in the 1.x line, `@aws-sdk/lib-dynamodb` 3 and Node 22 or
later.

## Use

```ts
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { dynamodbAdapter } from '@jmferreiratech/better-auth-dynamodb';
import { betterAuth } from 'better-auth';

const client = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});

export const auth = betterAuth({
  database: dynamodbAdapter({ client, tableName: 'auth' }),
  emailAndPassword: { enabled: true },
});
```

| Option      | Default             | What it does                                                                                             |
| ----------- | ------------------- | -------------------------------------------------------------------------------------------------------- |
| `client`    |                     | The `DynamoDBDocumentClient` to use. It must have `removeUndefinedValues` on.                            |
| `tableName` |                     | The table.                                                                                               |
| `keyPrefix` | none                | Put before every partition key, such as `AUTH#`, to share a table with other data.                       |
| `indexes`   | see [Table](#table) | The indexed fields of a model. Replaces the default for the models it names, and the others keep theirs. |
| `debugLogs` | `false`             | Better Auth's debug logs: a boolean, or one per method.                                                  |

## Table

The adapter does not create the table. It needs these string keys:

|              | Partition key | Sort key |
| ------------ | ------------- | -------- |
| Table        | `pk`          | `sk`     |
| Index `gsi1` | `gsi1pk`      | `gsi1sk` |
| Index `gsi2` | `gsi2pk`      | `gsi2sk` |

The adapter reads only keys from the indexes, so a `KEYS_ONLY` projection is enough. Turn TTL on for
the attribute `ttl` to have DynamoDB delete expired sessions and verifications. Rows of other models
never get a TTL, even with an `expiresAt`.

In Terraform or OpenTofu:

```hcl
resource "aws_dynamodb_table" "auth" {
  name         = "auth"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "pk"
  range_key    = "sk"

  dynamic "attribute" {
    for_each = ["pk", "sk", "gsi1pk", "gsi1sk", "gsi2pk", "gsi2sk"]
    content {
      name = attribute.value
      type = "S"
    }
  }

  dynamic "global_secondary_index" {
    for_each = ["gsi1", "gsi2"]
    content {
      name            = global_secondary_index.value
      hash_key        = "${global_secondary_index.value}pk"
      range_key       = "${global_secondary_index.value}sk"
      projection_type = "KEYS_ONLY"
    }
  }

  ttl {
    attribute_name = "ttl"
    enabled        = true
  }
}
```

The function's role needs `dynamodb:GetItem`, `PutItem`, `UpdateItem` and `DeleteItem` on the table,
and `dynamodb:Query` on the table and its indexes.

### What is stored

| Item                    | `pk`                              | `sk`     |
| ----------------------- | --------------------------------- | -------- |
| A row                   | `<prefix><model>`                 | `<id>`   |
| A unique value's marker | `<prefix><model>#<field>#<value>` | `unique` |

These fields are indexed by default:

| Model          | `gsi1`       | `gsi2`        |
| -------------- | ------------ | ------------- |
| `user`         | `email`      |               |
| `session`      | `token`      | `userId`      |
| `account`      | `userId`     | `accountId`   |
| `verification` | `identifier` |               |
| `rateLimit`    | `key`        |               |
| `apikey`       | `key`        | `referenceId` |

A plugin with other frequent lookups gets them through `indexes`. With the phone number plugin, for
example: `indexes: { user: { gsi1: 'email', gsi2: 'phoneNumber' } }`.

### Write to a row in your own transaction

`rowKey` gives the key of a row, to change it together with other data:

```ts
import { rowKey } from '@jmferreiratech/better-auth-dynamodb';

const disableUser = {
  Update: {
    TableName: 'auth',
    Key: rowKey({ model: 'user', id: userId }), // and `keyPrefix`, if the adapter has one
    UpdateExpression: 'SET disabled = :disabled',
    ConditionExpression: 'attribute_exists(pk)',
    ExpressionAttributeValues: { ':disabled': true },
  },
};
```

Declare the field in Better Auth's `additionalFields`, so that a concurrent update by the adapter
notices the change. Do not change an indexed field, a unique field or `expiresAt` this way: their
keys, markers and TTL would no longer match.

## Good to know

- **Unique fields.** Every field or index the schema marks as unique has a marker. A write that would
  repeat a value throws `UniqueConstraintError`. A row written without this adapter has no marker, so
  a lookup by a unique field finds it only if that field is also indexed.
- **Index lag.** DynamoDB updates indexes a moment after the table. A lookup by an indexed field that
  finds nothing asks again for about a third of a second. One that finds some rows does not wait, so a
  list, such as the sessions of a user, can miss a row written an instant before. Unique fields, such
  as `user.email` and `session.token`, do not depend on indexes, and neither do `updateMany` and
  `deleteMany`: ending every session of a user misses none that was already written.
- **Transactions.** DynamoDB has no interactive transactions, so the adapter declares
  `transaction: false`, and Better Auth runs multi-step operations one after the other.
- **Large models.** All rows of a model share one partition. That suits small and medium apps: one
  partition takes about 1,000 writes per second, and a query that no index serves, an
  `updateMany` or a `deleteMany` reads it whole.
- **Expired verifications.** Better Auth deletes them with a query that no index serves. With TTL on,
  `verification: { disableCleanup: true }` avoids that read.
- **Rate limits.** With `rateLimit.storage: 'database'`, Better Auth prunes old counters with a query
  that no index serves. A site with many visitors is better served by a `secondaryStorage`.
- **Reserved names.** A field cannot be stored as `pk`, `sk`, `ttl` or a key of the two indexes. The
  adapter refuses such a schema.
- **Ids** are Better Auth's generated strings. Numeric ids and
  `generateId: false` are not supported.

## Develop

Node 24, pnpm 12 and Docker:

```sh
pnpm install
docker compose up -d   # a local DynamoDB
pnpm test
pnpm lint && pnpm typecheck && pnpm format:check
```

To release, raise `version` in `package.json`. Once that is on `main` and the checks pass, CI
creates the tag and the release with the built package.

## License

[MIT](LICENSE)
