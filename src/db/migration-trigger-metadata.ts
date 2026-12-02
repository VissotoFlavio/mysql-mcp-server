import type { RowDataPacket } from 'mysql2';

import {
  MigrationAdministrationConflictError,
  MigrationAdministrationExecutionError,
  type MigrationAdministrationTarget,
} from '../migration-administration.js';
import type { CreateAppendOnlyTriggerInput, MigrationTriggerTable } from '../tools/create-append-only-trigger-input.js';

import type { ConnectionLayer } from './pool.js';

const FIND_TABLE_SQL =
  'SELECT TABLE_SCHEMA AS schemaName, TABLE_NAME AS tableName FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? LIMIT 2';
const FIND_TRIGGER_SQL =
  'SELECT TRIGGER_SCHEMA AS schemaName, TRIGGER_NAME AS triggerName FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ? AND TRIGGER_NAME = ? LIMIT 2';

interface TableRow extends RowDataPacket {
  readonly schemaName: string;
  readonly tableName: string;
}

interface TriggerRow extends RowDataPacket {
  readonly schemaName: string;
  readonly triggerName: string;
}

interface ColumnRow extends RowDataPacket {
  readonly schemaName: string;
  readonly tableName: string;
  readonly columnName: string;
}

async function validateTable(mysql: ConnectionLayer, target: MigrationTriggerTable): Promise<void> {
  let rows: TableRow[];
  try {
    [rows] = await mysql.query<TableRow[]>({ sql: FIND_TABLE_SQL, timeout: mysql.queryTimeoutMs }, [target.schema, target.table]);
  } catch {
    throw new MigrationAdministrationExecutionError(false);
  }
  if (!Array.isArray(rows) || rows.length !== 1 || typeof rows[0] !== 'object' || rows[0] === null) throw new MigrationAdministrationConflictError();
  if (rows[0].schemaName !== target.schema || rows[0].tableName !== target.table) throw new MigrationAdministrationExecutionError(false);
}

async function validateTriggerAbsent(mysql: ConnectionLayer, input: CreateAppendOnlyTriggerInput): Promise<void> {
  let rows: TriggerRow[];
  try {
    [rows] = await mysql.query<TriggerRow[]>({ sql: FIND_TRIGGER_SQL, timeout: mysql.queryTimeoutMs }, [input.source.schema, input.trigger]);
  } catch {
    throw new MigrationAdministrationExecutionError(false);
  }
  if (!Array.isArray(rows) || rows.length > 1) throw new MigrationAdministrationExecutionError(false);
  if (rows.length === 1) {
    if (typeof rows[0] !== 'object' || rows[0] === null || rows[0].schemaName !== input.source.schema || rows[0].triggerName !== input.trigger)
      throw new MigrationAdministrationExecutionError(false);
    throw new MigrationAdministrationConflictError();
  }
}

async function validateColumns(mysql: ConnectionLayer, target: MigrationTriggerTable, columns: readonly string[]): Promise<void> {
  const expected = new Set(columns);
  const placeholders = Array.from(expected, () => '?').join(', ');
  const sql =
    'SELECT TABLE_SCHEMA AS schemaName, TABLE_NAME AS tableName, COLUMN_NAME AS columnName FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME IN (' +
    placeholders +
    ')';
  let rows: ColumnRow[];
  try {
    [rows] = await mysql.query<ColumnRow[]>({ sql, timeout: mysql.queryTimeoutMs }, [target.schema, target.table, ...expected]);
  } catch {
    throw new MigrationAdministrationExecutionError(false);
  }
  if (!Array.isArray(rows) || rows.length !== expected.size) throw new MigrationAdministrationConflictError();
  const found = new Set<string>();
  for (const row of rows) {
    if (
      typeof row !== 'object' ||
      row === null ||
      row.schemaName !== target.schema ||
      row.tableName !== target.table ||
      typeof row.columnName !== 'string' ||
      !expected.has(row.columnName) ||
      found.has(row.columnName)
    )
      throw new MigrationAdministrationExecutionError(false);
    found.add(row.columnName);
  }
}

/** Verifies exact source, destination, trigger-name and column references before CREATE TRIGGER. */
export async function validateMigrationTriggerPreflight(mysql: ConnectionLayer, input: CreateAppendOnlyTriggerInput): Promise<void> {
  await validateTable(mysql, input.source);
  await validateTable(mysql, input.destination);
  await validateTriggerAbsent(mysql, input);
  await validateColumns(
    mysql,
    input.source,
    input.mappings.map((mapping) => mapping.sourceColumn),
  );
  await validateColumns(
    mysql,
    input.destination,
    input.mappings.map((mapping) => mapping.destinationColumn),
  );
}

/** Returns the confirmation and redacted-audit binding for the complete declarative trigger definition. */
export function migrationTriggerTarget(input: CreateAppendOnlyTriggerInput): MigrationAdministrationTarget {
  return Object.freeze({
    kind: 'trigger',
    schema: input.source.schema,
    table: input.source.table,
    trigger: input.trigger,
    timing: input.timing,
    event: input.event,
    destinationSchema: input.destination.schema,
    destinationTable: input.destination.table,
    mappings: input.mappings.map((mapping) => [mapping.destinationColumn, mapping.sourceRow, mapping.sourceColumn].join(':')).join(','),
  });
}
