import assert from 'node:assert/strict';
import test from 'node:test';

import { DropTableMetadataError, validateDropTableMetadata } from '../../src/db/metadata.js';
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
      if (options.sql.includes('VIEW_TABLE_USAGE') || options.sql.includes('information_schema.TRIGGERS')) return [[], []] as never;
      return [table, []] as never;
    },
    async verifyConnection() {},
    async close() {},
  };
}

test('validates a dependency-free DROP TABLE directly without an attestation', async () => {
  await assert.doesNotReject(validateDropTableMetadata(layer(), { schema: 'app', table: 'orders', reason: 'Remove it.' }));
});

test('rejects a known foreign-key dependency before direct DROP TABLE execution', async () => {
  await assert.rejects(
    validateDropTableMetadata(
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
        reason: 'Remove it.',
      },
    ),
    (error: unknown) => error instanceof DropTableMetadataError && error.code === 'MYSQL_DDL_STRUCTURE_INVALID',
  );
});
