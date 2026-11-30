import assert from 'node:assert/strict';
import test from 'node:test';

import { DropSchemaMetadataError, validateDropSchemaMetadata } from '../../src/db/metadata.js';
import type { ConnectionLayer } from '../../src/db/pool.js';

function layer(present = true): ConnectionLayer {
  return {
    queryTimeoutMs: 30_000,
    queryOptions: () => ({ timeout: 30_000 }),
    async query(options) {
      if (options.sql.includes('SCHEMATA')) return [present ? [{ schemaName: 'archive' }] : [], []] as never;
      return [[], []] as never;
    },
    async verifyConnection() {},
    async close() {},
  };
}

test('validates DROP SCHEMA metadata directly without a confirmation', async () => {
  await assert.doesNotReject(validateDropSchemaMetadata(layer(), { schema: 'archive', reason: 'Remove archive.' }));
});

test('rejects an inaccessible schema', async () => {
  await assert.rejects(
    validateDropSchemaMetadata(layer(false), { schema: 'archive', reason: 'Remove archive.' }),
    (error: unknown) => error instanceof DropSchemaMetadataError && error.code === 'MYSQL_DDL_SCHEMA_INVALID',
  );
});
