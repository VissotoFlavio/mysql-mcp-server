import type { RowDataPacket } from 'mysql2';

import type { AddCheckConstraintInput, DropCheckConstraintInput } from '../tools/add-check-constraint-input.js';

import type { ConnectionLayer } from './pool.js';

export class CheckMetadataError extends Error {
  constructor() {
    super('Unable to confirm CHECK constraint metadata.');
  }
}

export const checkListSql = `SELECT t.TABLE_NAME AS tableName, c.CONSTRAINT_NAME AS constraintName, c.ENFORCED AS enforced
 FROM information_schema.TABLES t LEFT JOIN information_schema.TABLE_CONSTRAINTS c
 ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME AND c.CONSTRAINT_TYPE = 'CHECK'
 WHERE t.TABLE_SCHEMA = ? AND t.TABLE_NAME = ? AND t.TABLE_TYPE = 'BASE TABLE'
 ORDER BY c.CONSTRAINT_NAME LIMIT 101`;

export function checkList(rows: Record<string, unknown>[], table: string) {
  if (!rows.length || rows.length > 101) throw new CheckMetadataError();
  const items = rows.slice(0, 100).flatMap((row) => {
    if (row.tableName !== table) throw new CheckMetadataError();
    if (rows.length === 1 && row.constraintName === null && row.enforced === null) return [];
    if (
      typeof row.constraintName !== 'string' ||
      !row.constraintName.length ||
      row.constraintName.length > 64 ||
      /[\p{Cc}\p{Cf}]/u.test(row.constraintName) ||
      (row.enforced !== 'YES' && row.enforced !== 'NO')
    )
      throw new CheckMetadataError();
    return [{ name: row.constraintName, enforced: row.enforced === 'YES' }];
  });
  return { items, hasMore: rows.length > 100 };
}

export async function checkMetadata(mysql: ConnectionLayer, input: AddCheckConstraintInput | DropCheckConstraintInput, after: boolean) {
  const { schema, table, constraint } = input;
  const [rows] = await mysql.query<RowDataPacket[]>({ sql: checkListSql, timeout: mysql.queryTimeoutMs }, [schema, table]);
  const { items, hasMore } = checkList(rows, table);
  const add = 'predicate' in input;
  const found = items.find((item) => item.name === constraint);
  const shouldExist = add ? after : !after;
  if (hasMore || (add && !after && items.length >= 100) || Boolean(found) !== shouldExist || (add && after && !found?.enforced))
    throw new CheckMetadataError();
  if (!after && add) {
    const [columns] = await mysql.query<RowDataPacket[]>(
      {
        sql: `SELECT DATA_TYPE AS dataType, EXTRA AS extra FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = ? LIMIT 2`,
        timeout: mysql.queryTimeoutMs,
      },
      [schema, table, input.predicate.column],
    );
    if (
      columns.length !== 1 ||
      !['tinyint', 'smallint', 'mediumint', 'int', 'bigint'].includes(columns[0].dataType) ||
      typeof columns[0].extra !== 'string' ||
      /auto_increment|generated/i.test(columns[0].extra)
    )
      throw new CheckMetadataError();
  }
}
