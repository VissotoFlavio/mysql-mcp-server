import type { McpServer, StandardSchemaWithJSON } from '@modelcontextprotocol/server';

import { toSafeDdlOutcome } from '../db/ddl-audit.js';
import { createDropSchemaStatement, type ConnectionLayerBundle, wasDdlSubmitted } from '../db/pool.js';
import { requestWriteApproval } from '../write-approval.js';

import { dropSchemaInputJsonSchema, normalizeDropSchemaInput, type DropSchemaInput } from './drop-schema-input.js';

type DropSchemaResult = Readonly<{
  operation: 'drop_schema';
  operationId: string;
  target: Readonly<{ schema: string }>;
  warnings: number;
}>;
type DropSchemaError = Readonly<{ code: string; message: string; retryAdvice?: 'VERIFY_STATE_BEFORE_RETRYING' }>;

const DROP_SCHEMA_ERROR_CODES = [
  'MYSQL_DDL_INVALID_ARGUMENT',
  'MYSQL_DDL_FAILED',
  'MYSQL_DDL_OUTCOME_UNKNOWN',
  'MYSQL_DDL_PERMISSION_DENIED',
  'MYSQL_DDL_SCHEMA_INVALID',
  'MYSQL_DDL_LOCK_TIMEOUT',
  'MYSQL_DDL_DEADLOCK',
  'MYSQL_DDL_STRUCTURE_INVALID',
  'MYSQL_DDL_METADATA_INVALID',
] as const;

const dropSchemaExecutionLocks = new Map<string, Promise<void>>();

async function withDropSchemaExecutionLock<T>(schema: string, operation: () => Promise<T>): Promise<T> {
  const previous = dropSchemaExecutionLocks.get(schema) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const queued = previous.then(() => current);
  dropSchemaExecutionLocks.set(schema, queued);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (dropSchemaExecutionLocks.get(schema) === queued) dropSchemaExecutionLocks.delete(schema);
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validInput(value: unknown): value is DropSchemaInput {
  return record(value) && Object.keys(value).length === 2 && typeof value.schema === 'string' && typeof value.reason === 'string';
}

function validResult(value: unknown): value is DropSchemaResult {
  return (
    record(value) &&
    Object.keys(value).length === 4 &&
    value.operation === 'drop_schema' &&
    typeof value.operationId === 'string' &&
    value.operationId.length > 0 &&
    record(value.target) &&
    Object.keys(value.target).length === 1 &&
    typeof value.target.schema === 'string' &&
    typeof value.warnings === 'number' &&
    Number.isSafeInteger(value.warnings) &&
    value.warnings >= 0
  );
}

function validError(value: unknown): value is DropSchemaError {
  if (!record(value)) return false;
  const keys = Object.keys(value);
  return (
    (keys.length === 2 || (keys.length === 3 && keys.includes('retryAdvice'))) &&
    typeof value.code === 'string' &&
    DROP_SCHEMA_ERROR_CODES.includes(value.code as (typeof DROP_SCHEMA_ERROR_CODES)[number]) &&
    typeof value.message === 'string' &&
    (value.retryAdvice === undefined || value.retryAdvice === 'VERIFY_STATE_BEFORE_RETRYING')
  );
}

export function dropSchemaOutputJsonSchema(): Record<string, unknown> {
  const result = {
    type: 'object',
    additionalProperties: false,
    required: ['operation', 'operationId', 'target', 'warnings'],
    properties: {
      operation: { const: 'drop_schema' },
      operationId: { type: 'string', minLength: 1 },
      target: { type: 'object', additionalProperties: false, required: ['schema'], properties: { schema: { type: 'string' } } },
      warnings: { type: 'integer', minimum: 0 },
    },
  };
  const error = {
    type: 'object',
    additionalProperties: false,
    required: ['code', 'message'],
    properties: { code: { enum: DROP_SCHEMA_ERROR_CODES }, message: { type: 'string' }, retryAdvice: { enum: ['VERIFY_STATE_BEFORE_RETRYING'] } },
  };
  return { anyOf: [result, error] };
}

const inputSchema: StandardSchemaWithJSON<DropSchemaInput> = {
  '~standard': {
    version: 1,
    vendor: 'mysql-mcp-server',
    validate(value: unknown) {
      return validInput(value) ? { value } : { issues: [{ message: 'Invalid arguments for drop_schema.' }] };
    },
    jsonSchema: { input: dropSchemaInputJsonSchema, output: dropSchemaInputJsonSchema },
  },
};

const outputSchema: StandardSchemaWithJSON<DropSchemaResult | DropSchemaError> = {
  '~standard': {
    version: 1,
    vendor: 'mysql-mcp-server',
    validate(value: unknown) {
      return validResult(value) || validError(value) ? { value } : { issues: [{ message: 'drop_schema result is invalid.' }] };
    },
    jsonSchema: { input: dropSchemaOutputJsonSchema, output: dropSchemaOutputJsonSchema },
  },
};

function errorResult(error: unknown) {
  const outcome = toSafeDdlOutcome(error, wasDdlSubmitted(error));
  const structuredContent = outcome.retryAdvice === undefined ? { code: outcome.code, message: outcome.message } : outcome;
  return { content: [{ type: 'text' as const, text: outcome.message }], structuredContent, isError: true };
}

/** Registers the structured, metadata-validated DROP SCHEMA operation. */
export function registerDropSchemaTool(server: McpServer, mysql: ConnectionLayerBundle): void {
  server.registerTool(
    'drop_schema',
    {
      title: 'Drop one bounded MySQL schema',
      description:
        'Drops one named schema after user approval and metadata validation. The operation is irreversible, destructive, audited, and is never retried automatically.',
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async (input, ctx) => {
      try {
        const normalized = normalizeDropSchemaInput(input);
        const approval = requestWriteApproval(server, ctx, 'drop_schema', input);
        if (approval) return approval;
        return await withDropSchemaExecutionLock(normalized.schema, async () => {
          const [result, operationId] = await mysql.ddl.executeDropSchemaWithOperationId(createDropSchemaStatement(normalized));
          const response: DropSchemaResult = Object.freeze({
            operation: 'drop_schema',
            operationId,
            target: Object.freeze({ schema: normalized.schema }),
            warnings: result.warningStatus,
          });
          return { content: [{ type: 'text' as const, text: JSON.stringify(response) }], structuredContent: response };
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}
