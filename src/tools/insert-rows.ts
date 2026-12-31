import type { McpServer, StandardSchemaWithJSON } from '@modelcontextprotocol/server';
import type { ResultSetHeader, RowDataPacket } from 'mysql2';

import { toSafeDmlOutcome } from '../db/dml-audit.js';
import { DmlMetadataError, validateDmlMetadata } from '../db/metadata.js';
import {
  createAuditedDmlStatement,
  DmlResultError,
  normalizeDmlInsertId,
  type ConnectionLayerBundle,
  type DmlStatement,
  wasDmlSubmitted,
} from '../db/pool.js';
import { requestWriteApproval } from '../write-approval.js';

import { output, shape, numeric } from './diagnostic-contract.js';
import {
  MAX_DML_COLUMNS,
  normalizeUpsertInput,
  DML_NO_CONTROL_CHARACTERS_JSON_SCHEMA_PATTERN,
  DML_SCALAR_JSON_SCHEMA,
  MAX_DML_IDENTIFIER_LENGTH,
  MAX_DML_PARAMETERS,
  MAX_DML_PAYLOAD_BYTES,
  MAX_DML_REASON_LENGTH,
  MAX_DML_ROWS,
  normalizeDmlInsertInput,
  type DmlInsertInput,
  type DmlScalar,
} from './dml-input.js';

type InsertRowsInput = Readonly<{
  schema: string;
  table: string;
  rows: readonly Readonly<Record<string, DmlScalar>>[];
  reason: string;
}>;

type InsertRowsResult = Readonly<{
  operation: 'insert';
  operationId: string;
  target: Readonly<{ schema: string; table: string }>;
  affectedRows: number;
  insertId: string | null;
  warnings: number;
}>;

type InsertRowsError = Readonly<{
  code: string;
  message: string;
  retryAdvice?: string;
}>;

const insertRowsInputSchema: StandardSchemaWithJSON<InsertRowsInput> = {
  '~standard': {
    version: 1,
    vendor: 'mysql-mcp-server',
    validate(value: unknown) {
      if (!isInsertRowsInputShape(value)) {
        return { issues: [{ message: 'Invalid arguments for insert_rows.' }] };
      }

      return { value };
    },
    jsonSchema: {
      input: () => insertRowsInputJsonSchema(),
      output: () => insertRowsInputJsonSchema(),
    },
  },
};

const insertRowsOutputSchema: StandardSchemaWithJSON<InsertRowsResult | InsertRowsError> = {
  '~standard': {
    version: 1,
    vendor: 'mysql-mcp-server',
    validate(value: unknown) {
      if (!isInsertRowsResult(value) && !isInsertRowsError(value)) {
        return { issues: [{ message: 'insert_rows result is invalid.' }] };
      }

      return { value };
    },
    jsonSchema: {
      input: () => insertRowsOutputJsonSchema(),
      output: () => insertRowsOutputJsonSchema(),
    },
  },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isInsertRowsInputShape(value: unknown): value is InsertRowsInput {
  if (!isRecord(value) || Object.keys(value).length !== 4) return false;
  return typeof value.schema === 'string' && typeof value.table === 'string' && typeof value.reason === 'string' && Array.isArray(value.rows);
}

function insertRowsInputJsonSchema() {
  return {
    type: 'object',
    description: `Insert 1-${MAX_DML_ROWS} rows with at most ${MAX_DML_COLUMNS} columns and ${MAX_DML_PARAMETERS} prepared parameters within a ${MAX_DML_PAYLOAD_BYTES}-byte JSON payload.`,
    'x-maxParameters': MAX_DML_PARAMETERS,
    'x-maxPayloadBytes': MAX_DML_PAYLOAD_BYTES,
    additionalProperties: false,
    required: ['schema', 'table', 'rows', 'reason'],
    properties: {
      schema: { type: 'string', minLength: 1, maxLength: MAX_DML_IDENTIFIER_LENGTH, pattern: DML_NO_CONTROL_CHARACTERS_JSON_SCHEMA_PATTERN },
      table: { type: 'string', minLength: 1, maxLength: MAX_DML_IDENTIFIER_LENGTH, pattern: DML_NO_CONTROL_CHARACTERS_JSON_SCHEMA_PATTERN },
      rows: {
        type: 'array',
        minItems: 1,
        maxItems: MAX_DML_ROWS,
        items: {
          type: 'object',
          minProperties: 1,
          maxProperties: MAX_DML_COLUMNS,
          propertyNames: {
            type: 'string',
            minLength: 1,
            maxLength: MAX_DML_IDENTIFIER_LENGTH,
            pattern: DML_NO_CONTROL_CHARACTERS_JSON_SCHEMA_PATTERN,
          },
          additionalProperties: DML_SCALAR_JSON_SCHEMA,
        },
      },
      reason: {
        type: 'string',
        minLength: 1,
        maxLength: MAX_DML_REASON_LENGTH,
        pattern: `^(?=.*\\S)${DML_NO_CONTROL_CHARACTERS_JSON_SCHEMA_PATTERN.slice(1)}`,
      },
    },
  };
}

function insertRowsOutputJsonSchema(): Record<string, unknown> {
  return {
    anyOf: [
      {
        type: 'object',
        additionalProperties: false,
        required: ['operation', 'operationId', 'target', 'affectedRows', 'insertId', 'warnings'],
        properties: {
          operation: { const: 'insert' },
          operationId: { type: 'string', minLength: 1 },
          target: {
            type: 'object',
            additionalProperties: false,
            required: ['schema', 'table'],
            properties: {
              schema: { type: 'string' },
              table: { type: 'string' },
            },
          },
          affectedRows: { type: 'integer', minimum: 0, maximum: MAX_DML_ROWS },
          insertId: { anyOf: [{ type: 'string' }, { type: 'null' }] },
          warnings: { type: 'integer', minimum: 0 },
        },
      },
      {
        type: 'object',
        additionalProperties: false,
        required: ['code', 'message'],
        properties: {
          code: {
            type: 'string',
            enum: [
              'MYSQL_DML_INVALID_ARGUMENT',
              'MYSQL_DML_INCOMPATIBLE_OBJECT',
              'MYSQL_DML_FAILED',
              'MYSQL_DML_OUTCOME_UNKNOWN',
              'MYSQL_CONSTRAINT_VIOLATION',
              'MYSQL_DUPLICATE_KEY',
              'MYSQL_FOREIGN_KEY_VIOLATION',
              'MYSQL_PERMISSION_DENIED',
            ],
          },
          message: { type: 'string' },
          retryAdvice: { enum: ['VERIFY_STATE_BEFORE_RETRYING'] },
        },
      },
    ],
  };
}

function isInsertRowsResult(value: unknown): value is InsertRowsResult {
  if (!isRecord(value) || Object.keys(value).length !== 6 || !isRecord(value.target)) return false;
  return (
    value.operation === 'insert' &&
    typeof value.operationId === 'string' &&
    Object.keys(value.target).length === 2 &&
    typeof value.target.schema === 'string' &&
    typeof value.target.table === 'string' &&
    typeof value.affectedRows === 'number' &&
    Number.isSafeInteger(value.affectedRows) &&
    value.affectedRows >= 0 &&
    value.affectedRows <= MAX_DML_ROWS &&
    (typeof value.insertId === 'string' || value.insertId === null) &&
    typeof value.warnings === 'number' &&
    Number.isSafeInteger(value.warnings) &&
    value.warnings >= 0
  );
}

function isInsertRowsError(value: unknown): value is InsertRowsError {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  return (
    (keys.length === 2 || (keys.length === 3 && keys.includes('retryAdvice'))) &&
    typeof value.code === 'string' &&
    typeof value.message === 'string' &&
    (value.retryAdvice === undefined || value.retryAdvice === 'VERIFY_STATE_BEFORE_RETRYING')
  );
}

function errorResult(error: unknown) {
  const outcome = toSafeDmlOutcome(error, wasDmlSubmitted(error));
  const structuredContent =
    outcome.retryAdvice === undefined
      ? { code: outcome.code, message: outcome.message }
      : { code: outcome.code, message: outcome.message, retryAdvice: outcome.retryAdvice };
  return {
    content: [{ type: 'text' as const, text: outcome.message }],
    structuredContent,
    isError: true,
  };
}

function safeCount(value: unknown): number {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === 'bigint' && value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER)) return Number(value);
  throw new Error('Invalid DML result count.');
}

function safeInsertId(value: unknown): string | null {
  return normalizeDmlInsertId(value);
}

function insertRowsResult(result: ResultSetHeader, operationId: string, input: DmlInsertInput): InsertRowsResult {
  const affectedRows = safeCount(result.affectedRows);
  if (affectedRows > MAX_DML_ROWS) throw new DmlResultError();
  return {
    operation: 'insert',
    operationId,
    target: { schema: input.target.schema, table: input.target.table },
    affectedRows,
    insertId: safeInsertId(result.insertId),
    warnings: safeCount(result.warningStatus),
  };
}

function upsertSchema() {
  const base = insertRowsInputJsonSchema();
  return {
    ...base,
    required: [...base.required, 'updateColumns'],
    properties: {
      ...base.properties,
      updateColumns: { type: 'array', uniqueItems: true, minItems: 1, maxItems: MAX_DML_COLUMNS, items: base.properties.rows.items.propertyNames },
    },
  };
}
const upsertInput: StandardSchemaWithJSON<InsertRowsInput & { updateColumns: string[] }> = {
  '~standard': {
    version: 1,
    vendor: 'mysql-mcp-server',
    validate(value) {
      try {
        normalizeUpsertInput(value);
        return { value: value as InsertRowsInput & { updateColumns: string[] } };
      } catch {
        return { issues: [{ message: 'Invalid arguments for upsert_rows.' }] };
      }
    },
    jsonSchema: { input: upsertSchema, output: upsertSchema },
  },
};

async function upsertStatement(mysql: ConnectionLayerBundle, input: ReturnType<typeof normalizeUpsertInput>) {
  const { schema, table } = input.target;
  const { primaryKey } = await validateDmlMetadata(mysql, schema, table, input.columns);
  if (
    !primaryKey.length ||
    primaryKey.some((key) => !input.columns.includes(key) || input.updateColumns.includes(key) || input.rows.some((row) => row[key] === null))
  ) {
    throw new DmlMetadataError('Upsert requires every primary key field and cannot update key columns.');
  }
  // ON DUPLICATE KEY UPDATE can match any unique key, even an invisible one.
  const [keys] = await mysql.query<RowDataPacket[]>(
    {
      ...mysql.queryOptions(),
      sql: `SELECT INDEX_NAME AS indexName, COLUMN_NAME AS columnName, SEQ_IN_INDEX AS positionInKey, SUB_PART AS prefixLength
 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND NON_UNIQUE = 0 ORDER BY INDEX_NAME, SEQ_IN_INDEX LIMIT 17`,
    },
    [schema, table],
  );
  if (
    !Array.isArray(keys) ||
    primaryKey.length > 16 ||
    keys.length !== primaryKey.length ||
    keys.some(
      (key, i) =>
        key.indexName !== 'PRIMARY' ||
        key.columnName !== primaryKey[i] ||
        (key.positionInKey !== i + 1 && key.positionInKey !== String(i + 1)) ||
        key.prefixLength !== null,
    )
  ) {
    throw new DmlMetadataError('Upsert requires a full primary key as the only unique index.');
  }
  return createAuditedDmlStatement('upsert', { ...input, conflictColumns: primaryKey });
}

export function registerInsertRowsTool(server: McpServer, mysql: ConnectionLayerBundle): void {
  server.registerTool(
    'upsert_rows',
    {
      description:
        'Insert bounded rows or update only updateColumns on primary-key conflict. Supply all primary keys. Other unique indexes and auto-increment keys are unsupported. Affected rows use MySQL counts.',
      inputSchema: upsertInput,
      outputSchema: output({
        operation: { const: 'upsert' },
        operationId: { type: 'string' },
        target: shape({ schema: { type: 'string' }, table: { type: 'string' } }),
        affectedRows: { ...numeric, maximum: 2 * MAX_DML_ROWS },
        warnings: numeric,
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async (input, ctx) => {
      try {
        const normalized = normalizeUpsertInput(input);
        const approval = requestWriteApproval(server, ctx, 'upsert_rows', input);
        if (approval) return approval;
        const statement = await upsertStatement(mysql, normalized);
        const [result, , operationId] = await mysql.dml.executeDmlWithOperationId<ResultSetHeader>(statement);
        const { schema, table } = normalized.target;
        const structuredContent = {
          operation: 'upsert',
          operationId,
          target: { schema, table },
          affectedRows: result.affectedRows,
          warnings: result.warningStatus,
        };
        return { structuredContent, content: [{ type: 'text' as const, text: JSON.stringify(structuredContent) }] };
      } catch (error) {
        return errorResult(error);
      }
    },
  );
  server.registerTool(
    'insert_rows',
    {
      title: 'Insert rows into a MySQL table',
      description:
        'Inserts bounded rows into one validated MySQL base table using one prepared statement. The operation is audited and requires user approval.',
      inputSchema: insertRowsInputSchema,
      outputSchema: insertRowsOutputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (input, ctx) => {
      let normalized: DmlInsertInput;
      try {
        normalized = normalizeDmlInsertInput(input);
        const approval = requestWriteApproval(server, ctx, 'insert_rows', input);
        if (approval) return approval;
        await validateDmlMetadata(mysql, normalized.target.schema, normalized.target.table, normalized.columns, { operation: 'insert' });
        const statement: DmlStatement = createAuditedDmlStatement('insert', normalized);
        const [result, , operationId] = await mysql.dml.executeDmlWithOperationId<ResultSetHeader>(statement);
        const response = insertRowsResult(result, operationId, normalized);
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(response) }],
          structuredContent: response,
        };
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}
