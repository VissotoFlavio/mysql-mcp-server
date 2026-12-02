import type { RowDataPacket } from 'mysql2';

import { MigrationAdministrationExecutionError, type MigrationAdministrationTarget } from '../migration-administration.js';
import type { SetBinaryLogTrustInput } from '../tools/binary-log-trust-input.js';

import type { ConnectionLayer } from './pool.js';

const READ_BINARY_LOG_TRUST_SQL =
  'SELECT @@GLOBAL.log_bin AS binaryLoggingEnabled, @@GLOBAL.log_bin_trust_function_creators AS trustFunctionCreatorsEnabled';

interface BinaryLogTrustRow extends RowDataPacket {
  readonly binaryLoggingEnabled: unknown;
  readonly trustFunctionCreatorsEnabled: unknown;
}

export interface BinaryLogTrustPrerequisite {
  readonly binaryLoggingEnabled: boolean;
  readonly trustFunctionCreatorsEnabled: boolean;
}

function booleanValue(value: unknown): boolean {
  if (value === 0 || value === '0' || value === false || value === 'OFF') return false;
  if (value === 1 || value === '1' || value === true || value === 'ON') return true;
  throw new MigrationAdministrationExecutionError(false);
}

/** Reads exactly the two safe global booleans needed to decide the trigger binary-log prerequisite. */
export async function readBinaryLogTrustPrerequisite(mysql: ConnectionLayer): Promise<BinaryLogTrustPrerequisite> {
  let rows: BinaryLogTrustRow[];
  try {
    [rows] = await mysql.query<BinaryLogTrustRow[]>({ sql: READ_BINARY_LOG_TRUST_SQL, timeout: mysql.queryTimeoutMs });
  } catch {
    throw new MigrationAdministrationExecutionError(false);
  }
  if (!Array.isArray(rows) || rows.length !== 1 || typeof rows[0] !== 'object' || rows[0] === null)
    throw new MigrationAdministrationExecutionError(false);
  return Object.freeze({
    binaryLoggingEnabled: booleanValue(rows[0].binaryLoggingEnabled),
    trustFunctionCreatorsEnabled: booleanValue(rows[0].trustFunctionCreatorsEnabled),
  });
}

/** Returns the confirmation target for one expected-to-explicit binary-log trust transition. */
export function binaryLogTrustTransitionTarget(input: SetBinaryLogTrustInput): MigrationAdministrationTarget {
  return Object.freeze({
    kind: 'binary_log_trust' as const,
    expected: input.expectedEnabled ? '1' : '0',
    enabled: input.enabled ? '1' : '0',
  });
}

/** Extends the audit target with the safe prior value actually preflighted before the global mutation. */
export function binaryLogTrustAuditTarget(input: SetBinaryLogTrustInput, previousEnabled: boolean): MigrationAdministrationTarget {
  return Object.freeze({
    kind: 'binary_log_trust' as const,
    expected: input.expectedEnabled ? '1' : '0',
    enabled: input.enabled ? '1' : '0',
    previous: previousEnabled ? '1' : '0',
  });
}
