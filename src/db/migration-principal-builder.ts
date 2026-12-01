import { normalizeCreateMigrationPrincipalInput, type CreateMigrationPrincipalInput } from '../tools/create-migration-principal-input.js';

export interface BuiltCreateMigrationPrincipalStatement {
  readonly sql: string;
  readonly values: readonly [string];
}

/** Keeps the secret separate from the CREATE USER template until the connection formats the command. */
export function buildCreateMigrationPrincipalStatement(
  input: CreateMigrationPrincipalInput,
  password: string,
): BuiltCreateMigrationPrincipalStatement {
  const normalized = normalizeCreateMigrationPrincipalInput(input);
  if (typeof password !== 'string' || password.length === 0) throw new Error('A non-empty principal password is required.');
  return Object.freeze({
    sql: `CREATE USER '${normalized.user}'@'${normalized.host}' IDENTIFIED BY ?`,
    values: Object.freeze([password] as const),
  });
}
