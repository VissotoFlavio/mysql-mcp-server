import { normalizeGrantMigrationPrivilegesInput, type GrantMigrationPrivilegesInput } from '../tools/grant-migration-privileges-input.js';

export interface BuiltGrantMigrationPrivilegesStatement {
  readonly sql: string;
}

function privilegeTarget(input: GrantMigrationPrivilegesInput): string {
  return input.target.scope === 'schema' ? `\`${input.target.schema}\`.*` : `\`${input.target.schema}\`.\`${input.target.table}\``;
}

function privilegeList(input: GrantMigrationPrivilegesInput): string {
  if (input.target.scope !== 'column') return input.privileges.join(', ');
  const columns = input.target.columns.map((column) => `\`${column}\``).join(', ');
  return input.privileges.map((privilege) => `${privilege} (${columns})`).join(', ');
}

function account(input: GrantMigrationPrivilegesInput): string {
  return `'${input.user}'@'${input.host}'`;
}

/** Produces one canonical schema-, table-, or column-scoped GRANT form from structured input. */
export function buildGrantMigrationPrivilegesStatement(input: GrantMigrationPrivilegesInput): BuiltGrantMigrationPrivilegesStatement {
  const normalized = normalizeGrantMigrationPrivilegesInput(input);
  return Object.freeze({ sql: `GRANT ${privilegeList(normalized)} ON ${privilegeTarget(normalized)} TO ${account(normalized)}` });
}

/** Produces one canonical schema-, table-, or column-scoped REVOKE form from structured input. */
export function buildRevokeMigrationPrivilegesStatement(input: GrantMigrationPrivilegesInput): BuiltGrantMigrationPrivilegesStatement {
  const normalized = normalizeGrantMigrationPrivilegesInput(input);
  return Object.freeze({ sql: `REVOKE ${privilegeList(normalized)} ON ${privilegeTarget(normalized)} FROM ${account(normalized)}` });
}
