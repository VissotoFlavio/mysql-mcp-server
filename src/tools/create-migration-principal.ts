import type { McpServer, StandardSchemaWithJSON } from '@modelcontextprotocol/server';

import type { Environment } from '../config.js';
import {
  migrationPrincipalTarget,
  readMigrationAdministrationEffectivePrincipal,
  validateMigrationPrincipalAbsent,
} from '../db/migration-principal-metadata.js';
import { createCreateMigrationPrincipalStatement, type ConnectionLayerBundle } from '../db/pool.js';
import {
  assertMigrationAdministrationConfirmation,
  createMigrationAdministrationAuditAttempt,
  resolveMigrationPrincipalPassword,
  toSafeMigrationAdministrationOutcome,
  wasMigrationAdministrationSubmitted,
  type MigrationAdministrationAuditWriter,
  type MigrationAdministrationConfig,
} from '../migration-administration.js';
import { requestWriteApproval } from '../write-approval.js';

import {
  createMigrationPrincipalInputJsonSchema,
  normalizeCreateMigrationPrincipalInput,
  type CreateMigrationPrincipalInput,
} from './create-migration-principal-input.js';

type CreateMigrationPrincipalResult = Readonly<{
  operation: 'create_migration_principal';
  operationId: string;
  target: Readonly<{ user: string; host: string }>;
  warnings: number;
}>;
type CreateMigrationPrincipalError = Readonly<{ code: string; message: string; retryAdvice?: 'VERIFY_STATE_BEFORE_RETRYING' }>;

export interface CreateMigrationPrincipalOptions {
  readonly configuration: MigrationAdministrationConfig;
  readonly environment: Environment;
  readonly auditWriter?: MigrationAdministrationAuditWriter;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validResult(value: unknown): value is CreateMigrationPrincipalResult {
  return (
    record(value) &&
    Object.keys(value).length === 4 &&
    value.operation === 'create_migration_principal' &&
    typeof value.operationId === 'string' &&
    record(value.target) &&
    Object.keys(value.target).length === 2 &&
    typeof value.target.user === 'string' &&
    typeof value.target.host === 'string' &&
    typeof value.warnings === 'number' &&
    Number.isSafeInteger(value.warnings) &&
    value.warnings >= 0
  );
}

function validError(value: unknown): value is CreateMigrationPrincipalError {
  return (
    record(value) &&
    (Object.keys(value).length === 2 || (Object.keys(value).length === 3 && value.retryAdvice === 'VERIFY_STATE_BEFORE_RETRYING')) &&
    typeof value.code === 'string' &&
    typeof value.message === 'string'
  );
}

const inputSchema: StandardSchemaWithJSON<CreateMigrationPrincipalInput> = {
  '~standard': {
    version: 1,
    vendor: 'mysql-mcp-server',
    validate(value: unknown) {
      try {
        return { value: normalizeCreateMigrationPrincipalInput(value) };
      } catch {
        return { issues: [{ message: 'Invalid arguments for create_migration_principal.' }] };
      }
    },
    jsonSchema: { input: createMigrationPrincipalInputJsonSchema, output: createMigrationPrincipalInputJsonSchema },
  },
};

export function createMigrationPrincipalOutputJsonSchema(): Record<string, unknown> {
  return {
    anyOf: [
      {
        type: 'object',
        additionalProperties: false,
        required: ['operation', 'operationId', 'target', 'warnings'],
        properties: {
          operation: { const: 'create_migration_principal' },
          operationId: { type: 'string', minLength: 1 },
          target: {
            type: 'object',
            additionalProperties: false,
            required: ['user', 'host'],
            properties: { user: { type: 'string' }, host: { type: 'string' } },
          },
          warnings: { type: 'integer', minimum: 0 },
        },
      },
      {
        type: 'object',
        additionalProperties: false,
        required: ['code', 'message'],
        properties: {
          code: { type: 'string' },
          message: { type: 'string' },
          retryAdvice: { const: 'VERIFY_STATE_BEFORE_RETRYING' },
        },
      },
    ],
  };
}

const outputSchema: StandardSchemaWithJSON<CreateMigrationPrincipalResult | CreateMigrationPrincipalError> = {
  '~standard': {
    version: 1,
    vendor: 'mysql-mcp-server',
    validate(value: unknown) {
      return validResult(value) || validError(value)
        ? { value: value as CreateMigrationPrincipalResult | CreateMigrationPrincipalError }
        : { issues: [{ message: 'create_migration_principal result is invalid.' }] };
    },
    jsonSchema: { input: createMigrationPrincipalOutputJsonSchema, output: createMigrationPrincipalOutputJsonSchema },
  },
};

function errorResult(error: unknown) {
  const outcome = toSafeMigrationAdministrationOutcome(error, wasMigrationAdministrationSubmitted(error));
  const structuredContent =
    outcome.retryAdvice === undefined
      ? { code: outcome.code, message: outcome.message }
      : { code: outcome.code, message: outcome.message, retryAdvice: outcome.retryAdvice };
  return { content: [{ type: 'text' as const, text: outcome.message }], structuredContent, isError: true };
}

/** Registers the bounded migration-principal creation tool. */
export function registerCreateMigrationPrincipalTool(
  server: McpServer,
  mysql: ConnectionLayerBundle,
  options: CreateMigrationPrincipalOptions,
): void {
  server.registerTool(
    'create_migration_principal',
    {
      title: 'Create one bounded MySQL migration principal',
      description:
        'Creates one absent MySQL account from an exact user and host identity, an approved local credential reference, and interactive approval. The host supports valid MySQL wildcard syntax. Password values are never accepted in tool input or returned.',
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (input, ctx) => {
      let audit: ReturnType<typeof createMigrationAdministrationAuditAttempt> | undefined;
      try {
        const normalized = normalizeCreateMigrationPrincipalInput(input);
        const approval = requestWriteApproval(server, ctx, 'create_migration_principal', input);
        if (approval) return approval;
        const target = migrationPrincipalTarget(normalized);
        if (normalized.confirmation !== undefined)
          assertMigrationAdministrationConfirmation('create_migration_principal', target, normalized.confirmation);
        const effectivePrincipal = await readMigrationAdministrationEffectivePrincipal(mysql);
        audit = createMigrationAdministrationAuditAttempt(
          { operation: 'create_migration_principal', effectivePrincipal, target },
          { writer: options.auditWriter },
        );
        await validateMigrationPrincipalAbsent(mysql, normalized);
        const password = resolveMigrationPrincipalPassword(options.configuration, normalized.credentialReference, options.environment);
        const statement = createCreateMigrationPrincipalStatement(normalized, password);
        audit.markSubmitted();
        const result = await mysql.migrationAdministration.executeCreateMigrationPrincipal(statement);
        audit.emit();
        const response: CreateMigrationPrincipalResult = Object.freeze({
          operation: 'create_migration_principal',
          operationId: audit.operationId,
          target: Object.freeze({ user: normalized.user, host: normalized.host }),
          warnings: result.warningStatus,
        });
        return { content: [{ type: 'text' as const, text: JSON.stringify(response) }], structuredContent: response };
      } catch (error) {
        if (audit !== undefined) {
          try {
            audit.emit({ error });
          } catch {
            /* preserve the sanitized execution outcome */
          }
        }
        return errorResult(error);
      }
    },
  );
}
