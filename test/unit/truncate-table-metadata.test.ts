import assert from 'node:assert/strict';
import test from 'node:test';

import { TruncateTableMetadataError, validateTruncateTableMetadata } from '../../src/db/metadata.js';
import type { ConnectionLayer } from '../../src/db/pool.js';

const table = [
  {
    schemaName: 'app',
    tableName: 'orders',
    tableType: 'BASE TABLE',
    createTime: '2026-11-09 20:00:00',
    columnName: 'id',
    dataType: 'bigint',
    isNullable: 'NO',
    columnKey: 'PRI',
  },
];

function layer(foreignKeys: readonly Record<string, unknown>[] = []): ConnectionLayer {
  return {
    queryTimeoutMs: 30_000,
    queryOptions: () => ({ timeout: 30_000 }),
    async query(options) {
      if (options.sql.includes('KEY_COLUMN_USAGE')) return [foreignKeys, []] as never;
      return [table, []] as never;
    },
    async verifyConnection() {},
    async close() {},
  };
}

test('validates a dependency-free TRUNCATE TABLE directly without an attestation', async () => {
  const result = await validateTruncateTableMetadata(layer(), { schema: 'app', table: 'orders', reason: 'Clear it.' });
  assert.match(result.shapeFingerprint, /^[0-9a-f]{64}$/u);
});

test('rejects a known foreign-key relationship before direct TRUNCATE TABLE execution', async () => {
  await assert.rejects(
    validateTruncateTableMetadata(
      layer([
        {
          constraintSchemaName: 'app',
          schemaName: 'app',
          tableName: 'child',
          constraintName: 'child_orders_fk',
          referencedSchemaName: 'app',
          referencedTableName: 'orders',
        },
      ]),
      {
        schema: 'app',
        table: 'orders',
        reason: 'Clear it.',
      },
    ),
    (error: unknown) => error instanceof TruncateTableMetadataError && error.code === 'MYSQL_DDL_STRUCTURE_INVALID',
  );
});
