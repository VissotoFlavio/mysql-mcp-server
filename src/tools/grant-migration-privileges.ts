import type { McpServer, StandardSchemaWithJSON } from '@modelcontextprotocol/server';

import type { Environment } from '../config.js';
import { migrationGrantTarget, validateMigrationGrantPrincipal, validateMigrationGrantTarget } from '../db/migration-grant-metadata.js';
import { readMigrationAdministrationEffectivePrincipal } from '../db/migration-principal-metadata.js';
import { createGrantMigrationPrivilegesStatement, type ConnectionLayerBundle } from '../db/pool.js';
import {
  assertMigrationAdministrationConfirmation,
  createMigrationAdministrationAuditAttempt,
  toSafeMigrationAdministrationOutcome,
  wasMigrationAdministrationSubmitted,
  type MigrationAdministrationAuditWriter,
  type MigrationAdministrationConfig,
} from '../migration-administration.js';
import { requestWriteApproval } from '../write-approval.js';

import {
  grantMigrationPrivilegesInputJsonSchema,
  normalizeGrantMigrationPrivilegesInput,
  type GrantMigrationPrivilegesInput,
  type MigrationGrantTarget,
} from './grant-migration-privileges-input.js';

type GrantMigrationPrivilegesResult = Readonly<{
  operation: 'grant_migration_privileges';
  operationId: string;
  privileges: readonly string[];
  target: MigrationGrantTarget;
  warnings: number;
}>;
type GrantMigrationPrivilegesError = Readonly<{ code: string; message: string; retryAdvice?: 'VERIFY_STATE_BEFORE_RETRYING' }>;

export interface GrantMigrationPrivilegesOptions {
  readonly configuration: MigrationAdministrationConfig;
  readonly auditWriter?: MigrationAdministrationAuditWriter;
  readonly environment: Environment;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validTarget(value: unknown): value is MigrationGrantTarget {
  return (
    record(value) &&
    ((Object.keys(value).length === 2 && value.scope === 'schema' && typeof value.schema === 'string') ||
      (Object.keys(value).length === 3 && value.scope === 'table' && typeof value.schema === 'string' && typeof value.table === 'string') ||
      (Object.keys(value).length === 4 &&
        value.scope === 'column' &&
        typeof value.schema === 'string' &&
        typeof value.table === 'string' &&
        Array.isArray(value.columns) &&
        value.columns.every((column) => typeof column === 'string')))
  );
}

function validResult(value: unknown): value is GrantMigrationPrivilegesResult {
  return (
    record(value) &&
    Object.keys(value).length === 5 &&
    value.operation === 'grant_migration_privileges' &&
    typeof value.operationId === 'string' &&
    Array.isArray(value.privileges) &&
    value.privileges.every((privilege) => typeof privilege === 'string') &&
    validTarget(value.target) &&
    typeof value.warnings === 'number' &&
    Number.isSafeInteger(value.warnings) &&
    value.warnings >= 0
  );
}

function validError(value: unknown): value is GrantMigrationPrivilegesError {
  return (
    record(value) &&
    (Object.keys(value).length === 2 || (Object.keys(value).length === 3 && value.retryAdvice === 'VERIFY_STATE_BEFORE_RETRYING')) &&
    typeof value.code === 'string' &&
    typeof value.message === 'string'
  );
}

const inputSchema: StandardSchemaWithJSON<GrantMigrationPrivilegesInput> = {
  '~standard': {
    version: 1,
    vendor: 'mysql-mcp-server',
    validate(value: unknown) {
      try {
        return { value: normalizeGrantMigrationPrivilegesInput(value) };
      } catch {
        return { issues: [{ message: 'Invalid arguments for grant_migration_privileges.' }] };
      }
    },
    jsonSchema: { input: grantMigrationPrivilegesInputJsonSchema, output: grantMigrationPrivilegesInputJsonSchema },
  },
};

export function grantMigrationPrivilegesOutputJsonSchema(): Record<string, unknown> {
  return {
    anyOf: [
      {
        type: 'object',
        additionalProperties: false,
        required: ['operation', 'operationId', 'privileges', 'target', 'warnings'],
        properties: {
          operation: { const: 'grant_migration_privileges' },
          operationId: { type: 'string', minLength: 1 },
          privileges: { type: 'array', minItems: 1, items: { type: 'string' } },
          target: {
            oneOf: [
              {
                type: 'object',
                additionalProperties: false,
                required: ['scope', 'schema'],
                properties: { scope: { const: 'schema' }, schema: { type: 'string' } },
              },
              {
                type: 'object',
                additionalProperties: false,
                required: ['scope', 'schema', 'table', 'columns'],
                properties: {
                  scope: { const: 'column' },
                  schema: { type: 'string' },
                  table: { type: 'string' },
                  columns: { type: 'array', minItems: 1, items: { type: 'string' } },
                },
              },
              {
                type: 'object',
                additionalProperties: false,
                required: ['scope', 'schema', 'table'],
                properties: { scope: { const: 'table' }, schema: { type: 'string' }, table: { type: 'string' } },
              },
            ],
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

const outputSchema: StandardSchemaWithJSON<GrantMigrationPrivilegesResult | GrantMigrationPrivilegesError> = {
  '~standard': {
    version: 1,
    vendor: 'mysql-mcp-server',
    validate(value: unknown) {
      return validResult(value) || validError(value)
        ? { value: value as GrantMigrationPrivilegesResult | GrantMigrationPrivilegesError }
        : { issues: [{ message: 'grant_migration_privileges result is invalid.' }] };
    },
    jsonSchema: { input: grantMigrationPrivilegesOutputJsonSchema, output: grantMigrationPrivilegesOutputJsonSchema },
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

/** Registers the  schema-, table-, or column-scoped structured GRANT tool. */
export function registerGrantMigrationPrivilegesTool(
  server: McpServer,
  mysql: ConnectionLayerBundle,
  options: GrantMigrationPrivilegesOptions,
): void {
  server.registerTool(
    'grant_migration_privileges',
    {
      title: 'Grant migration privileges on one schema, table, or column set',
      description:
        'Grants structurally valid MySQL privilege names to one existing account on one existing schema, table, or column set. MySQL determines privilege applicability and authorization. The tool accepts no raw SQL and returns no raw driver messages.',
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (input, ctx) => {
      let audit: ReturnType<typeof createMigrationAdministrationAuditAttempt> | undefined;
      try {
        const normalized = normalizeGrantMigrationPrivilegesInput(input);
        const approval = requestWriteApproval(server, ctx, 'grant_migration_privileges', input);
        if (approval) return approval;
        const target = migrationGrantTarget(normalized);
        if (normalized.confirmation !== undefined)
          assertMigrationAdministrationConfirmation('grant_migration_privileges', target, normalized.confirmation);
        const effectivePrincipal = await readMigrationAdministrationEffectivePrincipal(mysql);
        audit = createMigrationAdministrationAuditAttempt(
          { operation: 'grant_migration_privileges', effectivePrincipal, target },
          { writer: options.auditWriter },
        );
        await validateMigrationGrantPrincipal(mysql, normalized);
        await validateMigrationGrantTarget(mysql, normalized);
        const statement = createGrantMigrationPrivilegesStatement(normalized);
        audit.markSubmitted();
        const result = await mysql.migrationAdministration.executeGrantMigrationPrivileges(statement);
        audit.emit();
        const response: GrantMigrationPrivilegesResult = Object.freeze({
          operation: 'grant_migration_privileges',
          operationId: audit.operationId,
          privileges: normalized.privileges,
          target: normalized.target,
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
