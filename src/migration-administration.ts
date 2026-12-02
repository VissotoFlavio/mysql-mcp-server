import { createHash, randomUUID } from 'node:crypto';

import type { Environment } from './config.js';

export const MIGRATION_ADMINISTRATION_OPERATIONS = [
  'create_migration_principal',
  'grant_migration_privileges',
  'revoke_migration_privileges',
  'inspect_binary_log_trust',
  'set_binary_log_trust',
  'create_append_only_trigger',
] as const;

export type MigrationAdministrationOperation = (typeof MIGRATION_ADMINISTRATION_OPERATIONS)[number];
export type MigrationAdministrationTarget =
  | Readonly<{ kind: 'principal'; principal: string }>
  | Readonly<{ kind: 'schema'; schema: string }>
  | Readonly<{ kind: 'table'; schema: string; table: string }>
  | Readonly<{
      kind: 'grant' | 'revoke';
      principal: string;
      scope: 'schema' | 'table' | 'column';
      schema: string;
      table?: string;
      columns?: string;
      privileges: string;
    }>
  | Readonly<{ kind: 'binary_log_trust' }>
  | Readonly<{ kind: 'binary_log_trust'; expected: string; enabled: string }>
  | Readonly<{ kind: 'binary_log_trust'; expected: string; enabled: string; previous: string }>
  | Readonly<{
      kind: 'trigger';
      schema: string;
      table: string;
      trigger: string;
      timing: string;
      event: string;
      destinationSchema: string;
      destinationTable: string;
      mappings: string;
    }>;

export interface MigrationPrincipalCredentialReference {
  readonly passwordEnv: string;
}

export interface MigrationAdministrationConfig {
  readonly enabled: Readonly<Record<MigrationAdministrationOperation, boolean>>;
  readonly credentialReferences: Readonly<Record<string, MigrationPrincipalCredentialReference>>;
}

export type MigrationAdministrationAuditResult = 'succeeded' | 'rejected' | 'failed' | 'indeterminate';
export interface SafeMigrationAdministrationOutcome {
  readonly result: MigrationAdministrationAuditResult;
  readonly code:
    | 'MYSQL_MIGRATION_ADMIN_INVALID_ARGUMENT'
    | 'MYSQL_MIGRATION_ADMIN_CAPABILITY_DISABLED'
    | 'MYSQL_MIGRATION_ADMIN_PERMISSION_DENIED'
    | 'MYSQL_MIGRATION_ADMIN_CONFLICT'
    | 'MYSQL_MIGRATION_ADMIN_FAILED'
    | 'MYSQL_MIGRATION_ADMIN_OUTCOME_UNKNOWN';
  readonly message: string;
  readonly retryAdvice?: 'VERIFY_STATE_BEFORE_RETRYING';
}

export interface MigrationAdministrationAuditEvent {
  readonly event: 'migration_administration_attempt';
  readonly phase: 'started' | 'completed';
  readonly timestamp: string;
  readonly operationId: string;
  readonly operation: MigrationAdministrationOperation;
  readonly effectivePrincipalHash: string;
  readonly target: Readonly<{ kind: MigrationAdministrationTarget['kind']; hash: string }>;
  readonly requestHash: string;
  readonly durationMs: number | null;
  readonly result: MigrationAdministrationAuditResult | null;
  readonly code: SafeMigrationAdministrationOutcome['code'] | null;
  readonly retryAdvice: SafeMigrationAdministrationOutcome['retryAdvice'] | null;
}

export type MigrationAdministrationAuditWriter = (line: string) => void;
export interface MigrationAdministrationAuditAttempt {
  readonly operationId: string;
  readonly requestHash: string;
  markSubmitted(): void;
  emit(outcome?: Readonly<{ error?: unknown }>): MigrationAdministrationAuditEvent;
}

const CREDENTIAL_REFERENCES_ENVIRONMENT_NAME = 'MYSQL_MIGRATION_ADMIN_CREDENTIAL_REFERENCES';
const OPERATION_ENVIRONMENT_NAMES: Readonly<Record<MigrationAdministrationOperation, string>> = Object.freeze({
  create_migration_principal: 'MYSQL_MIGRATION_ADMIN_CREATE_PRINCIPAL_ENABLED',
  grant_migration_privileges: 'MYSQL_MIGRATION_ADMIN_GRANT_PRIVILEGES_ENABLED',
  revoke_migration_privileges: 'MYSQL_MIGRATION_ADMIN_REVOKE_PRIVILEGES_ENABLED',
  inspect_binary_log_trust: 'MYSQL_MIGRATION_ADMIN_BINARY_LOG_TRUST_ENABLED',
  set_binary_log_trust: 'MYSQL_MIGRATION_ADMIN_BINARY_LOG_TRUST_ENABLED',
  create_append_only_trigger: 'MYSQL_MIGRATION_ADMIN_CREATE_APPEND_ONLY_TRIGGER_ENABLED',
});
const REFERENCE_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u;
const PASSWORD_ENVIRONMENT_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u;
const IDENTIFIER = /^(?=.{1,4096}$)[^\0\r\n]+$/u;
const MAX_CREDENTIAL_REFERENCES = 16;

const OUTCOMES = Object.freeze({
  invalid: Object.freeze({
    result: 'rejected',
    code: 'MYSQL_MIGRATION_ADMIN_INVALID_ARGUMENT',
    message: 'The migration-administration request is invalid.',
  }),
  disabled: Object.freeze({
    result: 'rejected',
    code: 'MYSQL_MIGRATION_ADMIN_CAPABILITY_DISABLED',
    message: 'The requested migration-administration capability is disabled.',
  }),
  permission: Object.freeze({
    result: 'failed',
    code: 'MYSQL_MIGRATION_ADMIN_PERMISSION_DENIED',
    message: 'MySQL denied the migration-administration operation.',
  }),
  conflict: Object.freeze({
    result: 'rejected',
    code: 'MYSQL_MIGRATION_ADMIN_CONFLICT',
    message: 'The requested migration-administration target conflicts with current state.',
  }),
  failed: Object.freeze({ result: 'failed', code: 'MYSQL_MIGRATION_ADMIN_FAILED', message: 'The migration-administration operation failed.' }),
  unknown: Object.freeze({
    result: 'indeterminate',
    code: 'MYSQL_MIGRATION_ADMIN_OUTCOME_UNKNOWN',
    message: 'The migration-administration outcome is unknown.',
    retryAdvice: 'VERIFY_STATE_BEFORE_RETRYING',
  }),
});

export class MigrationAdministrationConfigurationError extends Error {
  readonly code = 'MYSQL_MIGRATION_ADMIN_CONFIGURATION_ERROR';

  constructor(message = 'The migration-administration configuration is invalid.') {
    super(message);
    this.name = 'MigrationAdministrationConfigurationError';
  }
}

export class MigrationAdministrationInputError extends Error {
  readonly code = 'MYSQL_MIGRATION_ADMIN_INVALID_ARGUMENT';

  constructor() {
    super('The migration-administration request is invalid.');
    this.name = 'MigrationAdministrationInputError';
  }
}

export class MigrationAdministrationCapabilityDisabledError extends Error {
  readonly code = 'MYSQL_MIGRATION_ADMIN_CAPABILITY_DISABLED';

  constructor() {
    super('The requested migration-administration capability is disabled.');
    this.name = 'MigrationAdministrationCapabilityDisabledError';
  }
}

export class MigrationAdministrationPermissionError extends Error {
  readonly code = 'MYSQL_MIGRATION_ADMIN_PERMISSION_DENIED';

  constructor() {
    super('MySQL denied the migration-administration operation.');
    this.name = 'MigrationAdministrationPermissionError';
  }
}

export class MigrationAdministrationConflictError extends Error {
  readonly code = 'MYSQL_MIGRATION_ADMIN_CONFLICT';

  constructor() {
    super('The requested migration-administration target conflicts with current state.');
    this.name = 'MigrationAdministrationConflictError';
  }
}

export class MigrationAdministrationExecutionError extends Error {
  constructor(readonly submitted: boolean) {
    super('The migration-administration operation could not be completed.');
    this.name = 'MigrationAdministrationExecutionError';
  }
}

export class MigrationAdministrationDriverError extends MigrationAdministrationExecutionError {
  constructor(
    readonly driverCode: string | undefined,
    submitted: boolean,
  ) {
    super(submitted);
    this.name = 'MigrationAdministrationDriverError';
  }
}

function configurationError(): never {
  throw new MigrationAdministrationConfigurationError();
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function optionalBoolean(environment: Environment, name: string): boolean {
  const value = environment[name];
  if (value === undefined) return false;
  if (value === 'true') return true;
  if (value === 'false') return false;
  configurationError();
}

function readCredentialReferences(environment: Environment): Readonly<Record<string, MigrationPrincipalCredentialReference>> {
  const raw = environment[CREDENTIAL_REFERENCES_ENVIRONMENT_NAME];
  if (raw === undefined) return Object.freeze(Object.create(null) as Record<string, MigrationPrincipalCredentialReference>);
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 8_192) configurationError();

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    configurationError();
  }
  if (!record(parsed)) configurationError();
  const entries = Object.entries(parsed);
  if (entries.length === 0 || entries.length > MAX_CREDENTIAL_REFERENCES) configurationError();

  const references = Object.create(null) as Record<string, MigrationPrincipalCredentialReference>;
  for (const [name, value] of entries) {
    if (
      !REFERENCE_NAME.test(name) ||
      !record(value) ||
      Object.keys(value).length !== 1 ||
      typeof value.passwordEnv !== 'string' ||
      !PASSWORD_ENVIRONMENT_NAME.test(value.passwordEnv)
    ) {
      configurationError();
    }
    references[name] = Object.freeze({ passwordEnv: value.passwordEnv });
  }
  return Object.freeze(references);
}

/** Loads the closed, disabled-by-default configuration for future migration-administration tools. */
export function loadMigrationAdministrationConfig(environment: Environment = process.env): MigrationAdministrationConfig {
  if (!environment || typeof environment !== 'object') configurationError();
  const enabled = Object.freeze(
    Object.fromEntries(
      MIGRATION_ADMINISTRATION_OPERATIONS.map((operation) => [operation, optionalBoolean(environment, OPERATION_ENVIRONMENT_NAMES[operation])]),
    ) as Record<MigrationAdministrationOperation, boolean>,
  );
  const credentialReferences = readCredentialReferences(environment);
  if (enabled.create_migration_principal && Object.keys(credentialReferences).length === 0) configurationError();
  return Object.freeze({ enabled, credentialReferences });
}

/** Resolves a configured secret only for the internal principal-creation executor; callers must never log or return it. */
export function resolveMigrationPrincipalPassword(
  config: MigrationAdministrationConfig,
  reference: string,
  environment: Environment = process.env,
): string {
  if (!config.enabled.create_migration_principal) throw new MigrationAdministrationCapabilityDisabledError();
  if (!REFERENCE_NAME.test(reference) || !Object.hasOwn(config.credentialReferences, reference)) configurationError();
  const value = environment[config.credentialReferences[reference].passwordEnv];
  if (typeof value !== 'string' || value.length === 0) configurationError();
  return value;
}

function normalizedTarget(target: MigrationAdministrationTarget): Readonly<Record<string, string>> {
  if (!record(target) || typeof target.kind !== 'string') throw new MigrationAdministrationInputError();
  const expected =
    target.kind === 'principal'
      ? ['kind', 'principal']
      : target.kind === 'schema'
        ? ['kind', 'schema']
        : target.kind === 'table'
          ? ['kind', 'schema', 'table']
          : (target.kind === 'grant' || target.kind === 'revoke') && target.scope === 'schema'
            ? ['kind', 'principal', 'scope', 'schema', 'privileges']
            : (target.kind === 'grant' || target.kind === 'revoke') && target.scope === 'table'
              ? ['kind', 'principal', 'scope', 'schema', 'table', 'privileges']
              : (target.kind === 'grant' || target.kind === 'revoke') && target.scope === 'column'
                ? ['kind', 'principal', 'scope', 'schema', 'table', 'columns', 'privileges']
                : target.kind === 'binary_log_trust' && Object.keys(target).length === 1
                  ? ['kind']
                  : target.kind === 'binary_log_trust' && Object.keys(target).length === 3
                    ? ['kind', 'expected', 'enabled']
                    : target.kind === 'binary_log_trust' && Object.keys(target).length === 4
                      ? ['kind', 'expected', 'enabled', 'previous']
                      : target.kind === 'trigger'
                        ? ['kind', 'schema', 'table', 'trigger', 'timing', 'event', 'destinationSchema', 'destinationTable', 'mappings']
                        : undefined;
  if (expected === undefined || Object.keys(target).length !== expected.length || Object.keys(target).some((key) => !expected.includes(key)))
    throw new MigrationAdministrationInputError();
  const normalized = Object.create(null) as Record<string, string>;
  for (const key of expected) {
    const value = target[key as keyof MigrationAdministrationTarget];
    if (typeof value !== 'string' || !IDENTIFIER.test(value)) throw new MigrationAdministrationInputError();
    normalized[key] = value;
  }
  return Object.freeze(normalized);
}

function targetHash(target: MigrationAdministrationTarget): string {
  return createHash('sha256')
    .update(JSON.stringify(normalizedTarget(target)), 'utf8')
    .digest('hex');
}

/** Returns the target-bound confirmation value required by a future structured migration-administration input. */
export function createMigrationAdministrationConfirmation(
  operation: MigrationAdministrationOperation,
  target: MigrationAdministrationTarget,
): string {
  if (!MIGRATION_ADMINISTRATION_OPERATIONS.includes(operation)) throw new MigrationAdministrationInputError();
  return `confirm:${operation}:${JSON.stringify(normalizedTarget(target))}`;
}

export function assertMigrationAdministrationConfirmation(
  operation: MigrationAdministrationOperation,
  target: MigrationAdministrationTarget,
  confirmation: unknown,
): void {
  if (typeof confirmation !== 'string' || confirmation !== createMigrationAdministrationConfirmation(operation, target))
    throw new MigrationAdministrationInputError();
}

function isInstance(value: unknown, type: { [Symbol.hasInstance](value: unknown): boolean }): boolean {
  try {
    return type[Symbol.hasInstance](value);
  } catch {
    return false;
  }
}

/** Converts only internally classified errors into the safe public outcome contract. */
export function toSafeMigrationAdministrationOutcome(error: unknown, submitted: boolean): SafeMigrationAdministrationOutcome {
  if (isInstance(error, MigrationAdministrationInputError) || isInstance(error, MigrationAdministrationConfigurationError)) return OUTCOMES.invalid;
  if (isInstance(error, MigrationAdministrationCapabilityDisabledError)) return OUTCOMES.disabled;
  if (isInstance(error, MigrationAdministrationPermissionError)) return OUTCOMES.permission;
  if (isInstance(error, MigrationAdministrationConflictError)) return OUTCOMES.conflict;
  if (isInstance(error, MigrationAdministrationDriverError)) {
    const code = (error as MigrationAdministrationDriverError).driverCode;
    if (
      [
        'ER_ACCESS_DENIED_ERROR',
        'ER_DBACCESS_DENIED_ERROR',
        'ER_TABLEACCESS_DENIED_ERROR',
        'ER_SPECIFIC_ACCESS_DENIED_ERROR',
        '1044',
        '1045',
        '1142',
        '1227',
      ].includes(code ?? '')
    )
      return OUTCOMES.permission;
    if (['ER_CANNOT_USER', 'ER_NONEXISTING_GRANT', '1396', '1141'].includes(code ?? '')) return OUTCOMES.conflict;
  }
  if (isInstance(error, MigrationAdministrationExecutionError))
    return (error as MigrationAdministrationExecutionError).submitted ? OUTCOMES.unknown : OUTCOMES.failed;
  return submitted ? OUTCOMES.unknown : OUTCOMES.failed;
}

export function wasMigrationAdministrationSubmitted(error: unknown): boolean {
  return isInstance(error, MigrationAdministrationExecutionError) && (error as MigrationAdministrationExecutionError).submitted === true;
}

function auditPrincipalHash(value: unknown): string {
  if (typeof value !== 'string' || !IDENTIFIER.test(value)) throw new MigrationAdministrationInputError();
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** Starts an audit lifecycle that records hashes and target kind only, never secret or SQL content. */
export function createMigrationAdministrationAuditAttempt(
  request: Readonly<{ operation: MigrationAdministrationOperation; effectivePrincipal: string; target: MigrationAdministrationTarget }>,
  options: Readonly<{ writer?: MigrationAdministrationAuditWriter; operationId?: () => string; now?: () => number }> = {},
): MigrationAdministrationAuditAttempt {
  if (!MIGRATION_ADMINISTRATION_OPERATIONS.includes(request.operation)) throw new MigrationAdministrationInputError();
  const operationId = (() => {
    const candidate = (options.operationId ?? randomUUID)();
    return typeof candidate === 'string' && candidate.length > 0 ? candidate : randomUUID();
  })();
  const effectivePrincipalHash = auditPrincipalHash(request.effectivePrincipal);
  const normalized = normalizedTarget(request.target);
  const requestHash = createHash('sha256')
    .update(JSON.stringify({ operation: request.operation, effectivePrincipalHash, target: normalized }), 'utf8')
    .digest('hex');
  const base = Object.freeze({
    event: 'migration_administration_attempt' as const,
    operationId,
    operation: request.operation,
    effectivePrincipalHash,
    target: Object.freeze({ kind: request.target.kind, hash: targetHash(request.target) }),
    requestHash,
  });
  const writer = options.writer ?? ((line: string) => process.stderr.write(`${line}\n`));
  const now = options.now ?? Date.now;
  const startedAt = now();
  writer(
    JSON.stringify({
      ...base,
      phase: 'started',
      timestamp: new Date(startedAt).toISOString(),
      durationMs: null,
      result: null,
      code: null,
      retryAdvice: null,
    } satisfies MigrationAdministrationAuditEvent),
  );
  let submitted = false;
  let emitted = false;
  return Object.freeze({
    operationId,
    requestHash,
    markSubmitted() {
      if (emitted) throw new MigrationAdministrationInputError();
      submitted = true;
    },
    emit(outcome: Readonly<{ error?: unknown }> = {}) {
      if (emitted) throw new MigrationAdministrationInputError();
      emitted = true;
      const safeOutcome =
        outcome.error === undefined ? (submitted ? undefined : OUTCOMES.invalid) : toSafeMigrationAdministrationOutcome(outcome.error, submitted);
      const completedAt = now();
      const event: MigrationAdministrationAuditEvent = Object.freeze({
        ...base,
        phase: 'completed',
        timestamp: new Date(completedAt).toISOString(),
        durationMs: Math.max(0, completedAt - startedAt),
        result: safeOutcome?.result ?? 'succeeded',
        code: safeOutcome?.code ?? null,
        retryAdvice: safeOutcome !== undefined && 'retryAdvice' in safeOutcome ? (safeOutcome.retryAdvice ?? null) : null,
      });
      try {
        writer(JSON.stringify(event));
      } catch {
        /* audit completion must not alter the execution outcome */
      }
      return event;
    },
  });
}
