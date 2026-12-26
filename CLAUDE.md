# CLAUDE.md

A DynamoDB adapter for Better Auth. `README.md` says how it is used and what it stores.

This repository is public. Never bring in anything from a private project that uses the adapter:
no names, domain terms, table names or known flaws.

## Commands

Node 24 (`.nvmrc`) and pnpm 12 (`npm install -g pnpm@12.15.0`, not corepack). The tests need the
local AWS emulator: `docker compose up -d`.

    pnpm format:check
    pnpm lint
    pnpm typecheck
    pnpm build
    pnpm test
    pnpm exec vitest run test/adapter.test.ts -t 'part of a test name'

## Code

- `src/adapter.ts`: the adapter, built with Better Auth's `createAdapterFactory`.
- `src/conditions.ts`: DynamoDB condition expressions.
- `src/keys.ts`: the keys of rows.
- `src/where.ts`: Better Auth's where clauses and sorting, in memory.

Rules to keep:

- No `Scan`. A test checks it.
- A public request must never cause a read of a whole partition, found or not. A test counts the rows.
- An index lags. It only says where a row is; what it holds comes from a consistent read of the table.
- Every write is conditioned on the row being as it was read, or is a native `UpdateItem`.
- A row and the markers of its unique fields are written in one transaction.
- The stored format is public: a change to keys or markers needs a migration and a major version
  (a minor one while the version is 0.x).

## Testing

Integration tests only, against a DynamoDB API. `test/better-auth-suites.test.ts` runs Better Auth's
own adapter suites, and `test/adapter.test.ts` covers what they do not: concurrency, uniqueness and
the stored format. Test titles describe behaviour.

## Dependencies

Exact versions, and none added without the owner's approval. The package itself has no runtime
dependencies, only peers.
