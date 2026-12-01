import type { ExecuteValues } from 'mysql2';

import { normalizeCreateMigrationPrincipalInput, type CreateMigrationPrincipalInput } from '../tools/create-migration-principal-input.js';

export interface BuiltCreateMigrationPrincipalStatement {
  readonly sql: string;
  readonly values: ExecuteValues;
}

/** Produces the only supported CREATE USER form. The secret remains a prepared value, never SQL text. */
export function buildCreateMigrationPrincipalStatement(
  input: CreateMigrationPrincipalInput,
  password: string,
): BuiltCreateMigrationPrincipalStatement {
  const normalized = normalizeCreateMigrationPrincipalInput(input);
  if (typeof password !== 'string' || password.length === 0) throw new Error('A non-empty principal password is required.');
  return Object.freeze({
    sql: `CREATE USER '${normalized.user}'@'${normalized.host}' IDENTIFIED BY ?`,
    values: [password],
  });
}
