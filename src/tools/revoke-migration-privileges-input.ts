import {
  grantMigrationPrivilegesInputJsonSchema,
  normalizeGrantMigrationPrivilegesInput,
  type GrantMigrationPrivilegesInput,
} from './grant-migration-privileges-input.js';

export type RevokeMigrationPrivilegesInput = GrantMigrationPrivilegesInput;

export class RevokeMigrationPrivilegesInputValidationError extends Error {
  readonly code = 'MYSQL_MIGRATION_ADMIN_INVALID_ARGUMENT';

  constructor() {
    super('Invalid arguments for revoke_migration_privileges.');
    this.name = 'RevokeMigrationPrivilegesInputValidationError';
  }
}

/** Reuses the exact bounded target and privilege grammar of the GRANT capability. */
export function normalizeRevokeMigrationPrivilegesInput(value: unknown): RevokeMigrationPrivilegesInput {
  try {
    return normalizeGrantMigrationPrivilegesInput(value);
  } catch {
    throw new RevokeMigrationPrivilegesInputValidationError();
  }
}

export function revokeMigrationPrivilegesInputJsonSchema(): Record<string, unknown> {
  return grantMigrationPrivilegesInputJsonSchema();
}
