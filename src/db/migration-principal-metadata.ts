import type { RowDataPacket } from 'mysql2';

import {
  MigrationAdministrationConflictError,
  MigrationAdministrationExecutionError,
  type MigrationAdministrationTarget,
} from '../migration-administration.js';
import type { CreateMigrationPrincipalInput } from '../tools/create-migration-principal-input.js';

import type { ConnectionLayer } from './pool.js';

const CURRENT_EFFECTIVE_PRINCIPAL_SQL = 'SELECT CURRENT_USER() AS effectivePrincipal';
const FIND_MIGRATION_PRINCIPAL_SQL = 'SELECT User AS user, Host AS host FROM mysql.user WHERE User = ? AND Host = ? LIMIT 2';

interface EffectivePrincipalRow extends RowDataPacket {
  readonly effectivePrincipal: string;
}

interface PrincipalRow extends RowDataPacket {
  readonly user: string;
  readonly host: string;
}

/** Reads only the effective account identity needed for redacted audit correlation. */
export async function readMigrationAdministrationEffectivePrincipal(mysql: ConnectionLayer): Promise<string> {
  try {
    const [rows] = await mysql.query<EffectivePrincipalRow[]>({ sql: CURRENT_EFFECTIVE_PRINCIPAL_SQL, timeout: mysql.queryTimeoutMs });
    if (
      !Array.isArray(rows) ||
      rows.length !== 1 ||
      typeof rows[0] !== 'object' ||
      rows[0] === null ||
      typeof rows[0].effectivePrincipal !== 'string' ||
      rows[0].effectivePrincipal.length === 0
    )
      throw new Error();
    return rows[0].effectivePrincipal;
  } catch {
    throw new MigrationAdministrationExecutionError(false);
  }
}

/** Performs the exact, bounded absence preflight immediately before CREATE USER. */
export async function validateMigrationPrincipalAbsent(mysql: ConnectionLayer, input: CreateMigrationPrincipalInput): Promise<void> {
  let rows: PrincipalRow[];
  try {
    [rows] = await mysql.query<PrincipalRow[]>({ sql: FIND_MIGRATION_PRINCIPAL_SQL, timeout: mysql.queryTimeoutMs }, [input.user, input.host]);
  } catch {
    throw new MigrationAdministrationExecutionError(false);
  }
  if (!Array.isArray(rows) || rows.length > 1) throw new MigrationAdministrationExecutionError(false);
  if (rows.length === 1) {
    if (typeof rows[0] !== 'object' || rows[0] === null || rows[0].user !== input.user || rows[0].host !== input.host)
      throw new MigrationAdministrationExecutionError(false);
    throw new MigrationAdministrationConflictError();
  }
}

export function migrationPrincipalTarget(input: CreateMigrationPrincipalInput): MigrationAdministrationTarget {
  return Object.freeze({ kind: 'principal', principal: `${input.user}@${input.host}` });
}
