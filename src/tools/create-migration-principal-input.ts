export const MAX_MIGRATION_PRINCIPAL_USER_LENGTH = 32;
export const MAX_MIGRATION_PRINCIPAL_HOST_LENGTH = 255;
export const MAX_MIGRATION_PRINCIPAL_CREDENTIAL_REFERENCE_LENGTH = 64;
export const MAX_MIGRATION_PRINCIPAL_CONFIRMATION_LENGTH = 1_024;
export const MAX_MIGRATION_PRINCIPAL_PAYLOAD_BYTES = 4_096;

const USER = /^[A-Za-z0-9][A-Za-z0-9._$-]{0,31}$/u;
const HOST = /^[A-Za-z0-9%_][A-Za-z0-9.%_:-]{0,254}$/u;
const CREDENTIAL_REFERENCE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u;

export interface CreateMigrationPrincipalInput {
  readonly user: string;
  readonly host: string;
  readonly credentialReference: string;
  readonly confirmation: string;
}

export class CreateMigrationPrincipalInputValidationError extends Error {
  readonly code = 'MYSQL_MIGRATION_ADMIN_INVALID_ARGUMENT';

  constructor() {
    super('Invalid arguments for create_migration_principal.');
    this.name = 'CreateMigrationPrincipalInputValidationError';
  }
}

function fail(): never {
  throw new CreateMigrationPrincipalInputValidationError();
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function string(value: unknown, maximumLength: number, expression: RegExp): string {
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

/** Normalizes one exact MySQL account identity. Host wildcards remain valid MySQL syntax and are intentionally accepted. */
export function normalizeCreateMigrationPrincipalInput(value: unknown): CreateMigrationPrincipalInput {
  if (
    !record(value) ||
    Object.keys(value).length !== 4 ||
    Object.keys(value).some((key) => !['user', 'host', 'credentialReference', 'confirmation'].includes(key))
  )
    fail();
  try {
    if (Buffer.byteLength(JSON.stringify(value), 'utf8') > MAX_MIGRATION_PRINCIPAL_PAYLOAD_BYTES) fail();
  } catch {
    fail();
  }
  const confirmation = value.confirmation;
  if (
    typeof confirmation !== 'string' ||
    confirmation.length === 0 ||
    confirmation.length > MAX_MIGRATION_PRINCIPAL_CONFIRMATION_LENGTH ||
    confirmation.includes('\0') ||
    /[\r\n]/u.test(confirmation)
  )
    fail();
  return Object.freeze({
    user: string(value.user, MAX_MIGRATION_PRINCIPAL_USER_LENGTH, USER),
    host: string(value.host, MAX_MIGRATION_PRINCIPAL_HOST_LENGTH, HOST),
    credentialReference: string(value.credentialReference, MAX_MIGRATION_PRINCIPAL_CREDENTIAL_REFERENCE_LENGTH, CREDENTIAL_REFERENCE),
    confirmation,
  });
}

export function createMigrationPrincipalInputJsonSchema(): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['user', 'host', 'credentialReference', 'confirmation'],
    properties: {
      user: { type: 'string', minLength: 1, maxLength: MAX_MIGRATION_PRINCIPAL_USER_LENGTH, pattern: USER.source },
      host: { type: 'string', minLength: 1, maxLength: MAX_MIGRATION_PRINCIPAL_HOST_LENGTH, pattern: HOST.source },
      credentialReference: {
        type: 'string',
        minLength: 1,
        maxLength: MAX_MIGRATION_PRINCIPAL_CREDENTIAL_REFERENCE_LENGTH,
        pattern: CREDENTIAL_REFERENCE.source,
      },
      confirmation: { type: 'string', minLength: 1, maxLength: MAX_MIGRATION_PRINCIPAL_CONFIRMATION_LENGTH },
    },
  };
}
