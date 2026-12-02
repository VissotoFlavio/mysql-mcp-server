import type { RowDataPacket } from 'mysql2';

import {
  MigrationAdministrationConflictError,
  MigrationAdministrationExecutionError,
  type MigrationAdministrationTarget,
} from '../migration-administration.js';
import type { GrantMigrationPrivilegesInput } from '../tools/grant-migration-privileges-input.js';

import type { ConnectionLayer } from './pool.js';

const FIND_MIGRATION_PRINCIPAL_SQL = 'SELECT User AS user, Host AS host FROM mysql.user WHERE User = ? AND Host = ? LIMIT 2';
const FIND_SCHEMA_SQL = 'SELECT SCHEMA_NAME AS schemaName FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ? LIMIT 2';
const FIND_TABLE_SQL =
  'SELECT TABLE_SCHEMA AS schemaName, TABLE_NAME AS tableName FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? LIMIT 2';

interface PrincipalRow extends RowDataPacket {
  readonly user: string;
  readonly host: string;
}

interface SchemaRow extends RowDataPacket {
  readonly schemaName: string;
}

interface TableRow extends RowDataPacket {
  readonly schemaName: string;
  readonly tableName: string;
}

/** Verifies that the exact grant recipient exists before execution. */
export async function validateMigrationGrantPrincipal(mysql: ConnectionLayer, input: GrantMigrationPrivilegesInput): Promise<void> {
  let rows: PrincipalRow[];
  try {
    [rows] = await mysql.query<PrincipalRow[]>({ sql: FIND_MIGRATION_PRINCIPAL_SQL, timeout: mysql.queryTimeoutMs }, [input.user, input.host]);
  } catch {
    throw new MigrationAdministrationExecutionError(false);
  }
  if (!Array.isArray(rows) || rows.length !== 1 || typeof rows[0] !== 'object' || rows[0] === null) throw new MigrationAdministrationConflictError();
  if (rows[0].user !== input.user || rows[0].host !== input.host) throw new MigrationAdministrationExecutionError(false);
}

/** Verifies one exact existing schema or table target before execution. */
export async function validateMigrationGrantTarget(mysql: ConnectionLayer, input: GrantMigrationPrivilegesInput): Promise<void> {
  if (input.target.scope === 'schema') {
    let rows: SchemaRow[];
    try {
      [rows] = await mysql.query<SchemaRow[]>({ sql: FIND_SCHEMA_SQL, timeout: mysql.queryTimeoutMs }, [input.target.schema]);
    } catch {
      throw new MigrationAdministrationExecutionError(false);
    }
    if (!Array.isArray(rows) || rows.length !== 1 || typeof rows[0] !== 'object' || rows[0] === null)
      throw new MigrationAdministrationConflictError();
    if (rows[0].schemaName !== input.target.schema) throw new MigrationAdministrationExecutionError(false);
    return;
  }

  let rows: TableRow[];
  try {
    [rows] = await mysql.query<TableRow[]>({ sql: FIND_TABLE_SQL, timeout: mysql.queryTimeoutMs }, [input.target.schema, input.target.table]);
  } catch {
    throw new MigrationAdministrationExecutionError(false);
  }
  if (!Array.isArray(rows) || rows.length !== 1 || typeof rows[0] !== 'object' || rows[0] === null) throw new MigrationAdministrationConflictError();
  if (rows[0].schemaName !== input.target.schema || rows[0].tableName !== input.target.table) throw new MigrationAdministrationExecutionError(false);
}

/** Returns the full confirmation and redacted-audit binding for one grant request. */
export function migrationGrantTarget(input: GrantMigrationPrivilegesInput): MigrationAdministrationTarget {
  const base = {
    kind: 'grant' as const,
    principal: `${input.user}@${input.host}`,
    scope: input.target.scope,
    schema: input.target.schema,
    privileges: input.privileges.join(', '),
  };
  return input.target.scope === 'schema' ? Object.freeze(base) : Object.freeze({ ...base, table: input.target.table });
}
