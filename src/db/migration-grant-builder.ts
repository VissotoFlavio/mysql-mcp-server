import { normalizeGrantMigrationPrivilegesInput, type GrantMigrationPrivilegesInput } from '../tools/grant-migration-privileges-input.js';

export interface BuiltGrantMigrationPrivilegesStatement {
  readonly sql: string;
}

/** Produces the one canonical schema- or table-scoped GRANT form from structured input. */
export function buildGrantMigrationPrivilegesStatement(input: GrantMigrationPrivilegesInput): BuiltGrantMigrationPrivilegesStatement {
  const normalized = normalizeGrantMigrationPrivilegesInput(input);
  const target =
    normalized.target.scope === 'schema' ? `\`${normalized.target.schema}\`.*` : `\`${normalized.target.schema}\`.\`${normalized.target.table}\``;
  return Object.freeze({ sql: `GRANT ${normalized.privileges.join(', ')} ON ${target} TO '${normalized.user}'@'${normalized.host}'` });
}
