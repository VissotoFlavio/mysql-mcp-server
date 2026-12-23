import type { McpServer, StandardSchemaWithJSON } from '@modelcontextprotocol/server';

import type { Environment } from '../config.js';
import { readMigrationAdministrationEffectivePrincipal } from '../db/migration-principal-metadata.js';
import { migrationTriggerTarget, validateMigrationTriggerPreflight } from '../db/migration-trigger-metadata.js';
import { createCreateAppendOnlyTriggerStatement, type ConnectionLayerBundle } from '../db/pool.js';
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
  createAppendOnlyTriggerInputJsonSchema,
  normalizeCreateAppendOnlyTriggerInput,
  type CreateAppendOnlyTriggerInput,
  type MigrationTriggerEvent,
  type MigrationTriggerMapping,
  type MigrationTriggerTable,
  type MigrationTriggerTiming,
} from './create-append-only-trigger-input.js';

type CreateAppendOnlyTriggerResult = Readonly<{
  operation: 'create_append_only_trigger';
  operationId: string;
  trigger: string;
  timing: MigrationTriggerTiming;
  event: MigrationTriggerEvent;
  source: MigrationTriggerTable;
  destination: MigrationTriggerTable;
  mappings: readonly MigrationTriggerMapping[];
  warnings: number;
}>;
type CreateAppendOnlyTriggerError = Readonly<{ code: string; message: string; retryAdvice?: 'VERIFY_STATE_BEFORE_RETRYING' }>;

export interface CreateAppendOnlyTriggerOptions {
  readonly configuration: MigrationAdministrationConfig;
  readonly auditWriter?: MigrationAdministrationAuditWriter;
  readonly environment: Environment;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validTable(value: unknown): value is MigrationTriggerTable {
  return record(value) && Object.keys(value).length === 2 && typeof value.schema === 'string' && typeof value.table === 'string';
}

function validMapping(value: unknown): value is MigrationTriggerMapping {
  return (
    record(value) &&
    Object.keys(value).length === 3 &&
    typeof value.destinationColumn === 'string' &&
    (value.sourceRow === 'OLD' || value.sourceRow === 'NEW') &&
    typeof value.sourceColumn === 'string'
  );
}

function validResult(value: unknown): value is CreateAppendOnlyTriggerResult {
  return (
    record(value) &&
    Object.keys(value).length === 9 &&
    value.operation === 'create_append_only_trigger' &&
    typeof value.operationId === 'string' &&
    typeof value.trigger === 'string' &&
    (value.timing === 'BEFORE' || value.timing === 'AFTER') &&
    (value.event === 'INSERT' || value.event === 'UPDATE' || value.event === 'DELETE') &&
    validTable(value.source) &&
    validTable(value.destination) &&
    Array.isArray(value.mappings) &&
    value.mappings.every(validMapping) &&
    typeof value.warnings === 'number' &&
    Number.isSafeInteger(value.warnings) &&
    value.warnings >= 0
  );
}

function validError(value: unknown): value is CreateAppendOnlyTriggerError {
  return (
    record(value) &&
    (Object.keys(value).length === 2 || (Object.keys(value).length === 3 && value.retryAdvice === 'VERIFY_STATE_BEFORE_RETRYING')) &&
    typeof value.code === 'string' &&
    typeof value.message === 'string'
  );
}

const inputSchema: StandardSchemaWithJSON<CreateAppendOnlyTriggerInput> = {
  '~standard': {
    version: 1,
    vendor: 'mysql-mcp-server',
    validate(value: unknown) {
      try {
        return { value: normalizeCreateAppendOnlyTriggerInput(value) };
      } catch {
        return { issues: [{ message: 'Invalid arguments for create_append_only_trigger.' }] };
      }
    },
    jsonSchema: { input: createAppendOnlyTriggerInputJsonSchema, output: createAppendOnlyTriggerInputJsonSchema },
  },
};

export function createAppendOnlyTriggerOutputJsonSchema(): Record<string, unknown> {
  const table = {
    type: 'object',
    additionalProperties: false,
    required: ['schema', 'table'],
    properties: { schema: { type: 'string' }, table: { type: 'string' } },
  };
  const mappings = {
    type: 'array',
    minItems: 1,
    items: {
      type: 'object',
      additionalProperties: false,
      required: ['destinationColumn', 'sourceRow', 'sourceColumn'],
      properties: {
        destinationColumn: { type: 'string' },
        sourceRow: { enum: ['OLD', 'NEW'] },
        sourceColumn: { type: 'string' },
      },
    },
  };
  return {
    anyOf: [
      {
        type: 'object',
        additionalProperties: false,
        required: ['operation', 'operationId', 'trigger', 'timing', 'event', 'source', 'destination', 'mappings', 'warnings'],
        properties: {
          operation: { const: 'create_append_only_trigger' },
          operationId: { type: 'string', minLength: 1 },
          trigger: { type: 'string' },
          timing: { enum: ['BEFORE', 'AFTER'] },
          event: { enum: ['INSERT', 'UPDATE', 'DELETE'] },
          source: table,
          destination: table,
          mappings,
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

const outputSchema: StandardSchemaWithJSON<CreateAppendOnlyTriggerResult | CreateAppendOnlyTriggerError> = {
  '~standard': {
    version: 1,
    vendor: 'mysql-mcp-server',
    validate(value: unknown) {
      return validResult(value) || validError(value)
        ? { value: value as CreateAppendOnlyTriggerResult | CreateAppendOnlyTriggerError }
        : { issues: [{ message: 'create_append_only_trigger result is invalid.' }] };
    },
    jsonSchema: { input: createAppendOnlyTriggerOutputJsonSchema, output: createAppendOnlyTriggerOutputJsonSchema },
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

/** Registers the  fully declarative row-level INSERT trigger capability. */
export function registerCreateAppendOnlyTriggerTool(server: McpServer, mysql: ConnectionLayerBundle, options: CreateAppendOnlyTriggerOptions): void {
  server.registerTool(
    'create_append_only_trigger',
    {
      title: 'Create one declarative row-level migration trigger',
      description:
        'Creates a named BEFORE or AFTER INSERT, UPDATE, or DELETE trigger from caller-declared source, destination and column mappings. It accepts no raw SQL or trigger body and returns no raw driver messages.',
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (input, ctx) => {
      let audit: ReturnType<typeof createMigrationAdministrationAuditAttempt> | undefined;
      try {
        const normalized = normalizeCreateAppendOnlyTriggerInput(input);
        const approval = requestWriteApproval(server, ctx, 'create_append_only_trigger', input);
        if (approval) return approval;
        const target = migrationTriggerTarget(normalized);
        if (normalized.confirmation !== undefined)
          assertMigrationAdministrationConfirmation('create_append_only_trigger', target, normalized.confirmation);
        const effectivePrincipal = await readMigrationAdministrationEffectivePrincipal(mysql);
        audit = createMigrationAdministrationAuditAttempt(
          { operation: 'create_append_only_trigger', effectivePrincipal, target },
          { writer: options.auditWriter },
        );
        await validateMigrationTriggerPreflight(mysql, normalized);
        const statement = createCreateAppendOnlyTriggerStatement(normalized);
        audit.markSubmitted();
        const result = await mysql.migrationAdministration.executeCreateAppendOnlyTrigger(statement);
        audit.emit();
        const response: CreateAppendOnlyTriggerResult = Object.freeze({
          operation: 'create_append_only_trigger',
          operationId: audit.operationId,
          trigger: normalized.trigger,
          timing: normalized.timing,
          event: normalized.event,
          source: normalized.source,
          destination: normalized.destination,
          mappings: normalized.mappings,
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
