export const MAX_MIGRATION_GRANT_USER_LENGTH = 32;
export const MAX_MIGRATION_GRANT_HOST_LENGTH = 255;
export const MAX_MIGRATION_GRANT_IDENTIFIER_LENGTH = 64;
export const MAX_MIGRATION_GRANT_PRIVILEGES = 32;
export const MAX_MIGRATION_GRANT_PRIVILEGE_LENGTH = 64;
export const MAX_MIGRATION_GRANT_COLUMNS = 32;
export const MAX_MIGRATION_GRANT_CONFIRMATION_LENGTH = 4_096;
export const MAX_MIGRATION_GRANT_PAYLOAD_BYTES = 8_192;

const USER = /^[A-Za-z0-9][A-Za-z0-9._$-]{0,31}$/u;
const HOST = /^[A-Za-z0-9%_][A-Za-z0-9.%_:-]{0,254}$/u;
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_$]{0,63}$/u;
const PRIVILEGE = /^[A-Za-z][A-Za-z_]*(?: [A-Za-z][A-Za-z_]*)*$/u;

export type MigrationGrantTarget =
  | Readonly<{ scope: 'schema'; schema: string }>
  | Readonly<{ scope: 'table'; schema: string; table: string }>
  | Readonly<{ scope: 'column'; schema: string; table: string; columns: readonly string[] }>;

export interface GrantMigrationPrivilegesInput {
  readonly user: string;
  readonly host: string;
  readonly privileges: readonly string[];
  readonly target: MigrationGrantTarget;
  readonly confirmation: string;
}

export class GrantMigrationPrivilegesInputValidationError extends Error {
  readonly code = 'MYSQL_MIGRATION_ADMIN_INVALID_ARGUMENT';

  constructor() {
    super('Invalid arguments for grant_migration_privileges.');
    this.name = 'GrantMigrationPrivilegesInputValidationError';
  }
}

function fail(): never {
  throw new GrantMigrationPrivilegesInputValidationError();
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function boundedString(value: unknown, maximumLength: number, expression: RegExp): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > maximumLength ||
    value.includes('\0') ||
    /[\r\n]/u.test(value) ||
    !expression.test(value)
  )
    fail();
  return value;
}

function normalizePrivileges(value: unknown): readonly string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_MIGRATION_GRANT_PRIVILEGES) fail();
  return Object.freeze(value.map((privilege) => boundedString(privilege, MAX_MIGRATION_GRANT_PRIVILEGE_LENGTH, PRIVILEGE).toUpperCase()));
}

function normalizeTarget(value: unknown): MigrationGrantTarget {
  if (!record(value) || typeof value.scope !== 'string') fail();
  if (value.scope === 'schema') {
    if (Object.keys(value).length !== 2 || Object.keys(value).some((key) => !['scope', 'schema'].includes(key))) fail();
    return Object.freeze({ scope: 'schema', schema: boundedString(value.schema, MAX_MIGRATION_GRANT_IDENTIFIER_LENGTH, IDENTIFIER) });
  }
  if (value.scope === 'table') {
    if (Object.keys(value).length !== 3 || Object.keys(value).some((key) => !['scope', 'schema', 'table'].includes(key))) fail();
    return Object.freeze({
      scope: 'table',
      schema: boundedString(value.schema, MAX_MIGRATION_GRANT_IDENTIFIER_LENGTH, IDENTIFIER),
      table: boundedString(value.table, MAX_MIGRATION_GRANT_IDENTIFIER_LENGTH, IDENTIFIER),
    });
  }
  if (value.scope === 'column') {
    if (Object.keys(value).length !== 4 || Object.keys(value).some((key) => !['scope', 'schema', 'table', 'columns'].includes(key))) fail();
    if (!Array.isArray(value.columns) || value.columns.length === 0 || value.columns.length > MAX_MIGRATION_GRANT_COLUMNS) fail();
    const columns = value.columns.map((column) => boundedString(column, MAX_MIGRATION_GRANT_IDENTIFIER_LENGTH, IDENTIFIER));
    if (new Set(columns).size !== columns.length) fail();
    return Object.freeze({
      scope: 'column',
      schema: boundedString(value.schema, MAX_MIGRATION_GRANT_IDENTIFIER_LENGTH, IDENTIFIER),
      table: boundedString(value.table, MAX_MIGRATION_GRANT_IDENTIFIER_LENGTH, IDENTIFIER),
      columns: Object.freeze(columns),
    });
  }
  fail();
}

/** Normalizes one schema-, table-, or column-scoped privilege request without applying a privilege allowlist. */
export function normalizeGrantMigrationPrivilegesInput(value: unknown): GrantMigrationPrivilegesInput {
  if (
    !record(value) ||
    Object.keys(value).length !== 5 ||
    Object.keys(value).some((key) => !['user', 'host', 'privileges', 'target', 'confirmation'].includes(key))
  )
    fail();
  try {
    if (Buffer.byteLength(JSON.stringify(value), 'utf8') > MAX_MIGRATION_GRANT_PAYLOAD_BYTES) fail();
  } catch {
    fail();
  }
  const confirmation = value.confirmation;
  if (
    typeof confirmation !== 'string' ||
    confirmation.length === 0 ||
    confirmation.length > MAX_MIGRATION_GRANT_CONFIRMATION_LENGTH ||
    confirmation.includes('\0') ||
    /[\r\n]/u.test(confirmation)
  )
    fail();
  return Object.freeze({
    user: boundedString(value.user, MAX_MIGRATION_GRANT_USER_LENGTH, USER),
    host: boundedString(value.host, MAX_MIGRATION_GRANT_HOST_LENGTH, HOST),
    privileges: normalizePrivileges(value.privileges),
    target: normalizeTarget(value.target),
    confirmation,
  });
}

export function grantMigrationPrivilegesInputJsonSchema(): Record<string, unknown> {
  const target = {
    oneOf: [
      {
        type: 'object',
        additionalProperties: false,
        required: ['scope', 'schema'],
        properties: {
          scope: { const: 'schema' },
          schema: { type: 'string', minLength: 1, maxLength: MAX_MIGRATION_GRANT_IDENTIFIER_LENGTH, pattern: IDENTIFIER.source },
        },
      },
      {
        type: 'object',
        additionalProperties: false,
        required: ['scope', 'schema', 'table', 'columns'],
        properties: {
          scope: { const: 'column' },
          schema: { type: 'string', minLength: 1, maxLength: MAX_MIGRATION_GRANT_IDENTIFIER_LENGTH, pattern: IDENTIFIER.source },
          table: { type: 'string', minLength: 1, maxLength: MAX_MIGRATION_GRANT_IDENTIFIER_LENGTH, pattern: IDENTIFIER.source },
          columns: {
            type: 'array',
            minItems: 1,
            maxItems: MAX_MIGRATION_GRANT_COLUMNS,
            uniqueItems: true,
            items: { type: 'string', minLength: 1, maxLength: MAX_MIGRATION_GRANT_IDENTIFIER_LENGTH, pattern: IDENTIFIER.source },
          },
        },
      },
      {
        type: 'object',
        additionalProperties: false,
        required: ['scope', 'schema', 'table'],
        properties: {
          scope: { const: 'table' },
          schema: { type: 'string', minLength: 1, maxLength: MAX_MIGRATION_GRANT_IDENTIFIER_LENGTH, pattern: IDENTIFIER.source },
          table: { type: 'string', minLength: 1, maxLength: MAX_MIGRATION_GRANT_IDENTIFIER_LENGTH, pattern: IDENTIFIER.source },
        },
      },
    ],
  };
  return {
    type: 'object',
    additionalProperties: false,
    required: ['user', 'host', 'privileges', 'target', 'confirmation'],
    properties: {
      user: { type: 'string', minLength: 1, maxLength: MAX_MIGRATION_GRANT_USER_LENGTH, pattern: USER.source },
      host: { type: 'string', minLength: 1, maxLength: MAX_MIGRATION_GRANT_HOST_LENGTH, pattern: HOST.source },
      privileges: {
        type: 'array',
        minItems: 1,
        maxItems: MAX_MIGRATION_GRANT_PRIVILEGES,
        items: { type: 'string', minLength: 1, maxLength: MAX_MIGRATION_GRANT_PRIVILEGE_LENGTH, pattern: PRIVILEGE.source },
      },
      target,
      confirmation: { type: 'string', minLength: 1, maxLength: MAX_MIGRATION_GRANT_CONFIRMATION_LENGTH },
    },
  };
}
