import type { McpServer, StandardSchemaWithJSON } from '@modelcontextprotocol/server';
import type { RowDataPacket } from 'mysql2';

import { toSafeDmlOutcome } from '../db/dml-audit.js';
import { buildDmlPreviewStatement, type DmlBuilderInput } from '../db/dml-builder.js';
import { DmlMetadataError, validateDmlMetadata } from '../db/metadata.js';
import type { ConnectionLayerBundle } from '../db/pool.js';

import { normalizeDeleteRowsInput, type NormalizedDeleteRowsInput } from './delete-rows.js';
import { normalizeUpdateRowsInput, type NormalizedUpdateRowsInput } from './update-rows.js';

type PreviewResult = Readonly<{
  operation: 'update' | 'delete';
  target: Readonly<{ schema: string; table: string }>;
  matchedRows: number;
  requestedLimit: number;
  hasMoreMatches: boolean;
  countIsExact: boolean;
}>;

type PreviewError = Readonly<{ code: string; message: string }>;

function schema(name: string, properties: Record<string, unknown>, required: readonly string[]): StandardSchemaWithJSON<Record<string, unknown>> {
  return {
    '~standard': {
      version: 1,
      vendor: 'mysql-mcp-server',
      validate(value: unknown) {
        if (typeof value !== 'object' || value === null || Array.isArray(value)) return { issues: [{ message: `Invalid arguments for ${name}.` }] };
        return { value: value as Record<string, unknown> };
      },
      jsonSchema: {
        input: () => ({ type: 'object', additionalProperties: false, required, properties }),
        output: () => ({ type: 'object', additionalProperties: false, required, properties }),
      },
    },
  };
}

const targetProperties = {
  schema: { type: 'string', minLength: 1 },
  table: { type: 'string', minLength: 1 },
  filters: { type: 'array', minItems: 1 },
  limit: { type: 'integer', minimum: 1 },
  reason: { type: 'string', minLength: 1 },
};

const updatePreviewSchema = schema('preview_update_rows', { ...targetProperties, values: { type: 'object', minProperties: 1 } }, [
  'schema',
  'table',
  'values',
  'filters',
  'limit',
  'reason',
]);
const deletePreviewSchema = schema('preview_delete_rows', targetProperties, ['schema', 'table', 'filters', 'limit', 'reason']);
const previewOutputSchema = schema(
  'DML preview result',
  {
    operation: { enum: ['update', 'delete'] },
    target: { type: 'object' },
    matchedRows: { type: 'integer', minimum: 0 },
    requestedLimit: { type: 'integer', minimum: 1 },
    hasMoreMatches: { type: 'boolean' },
    countIsExact: { type: 'boolean' },
  },
  ['operation', 'target', 'matchedRows', 'requestedLimit', 'hasMoreMatches', 'countIsExact'],
);

function statementInput(
  input: NormalizedUpdateRowsInput | NormalizedDeleteRowsInput,
  metadata: Awaited<ReturnType<typeof validateDmlMetadata>>,
): DmlBuilderInput {
  return {
    target: input.target,
    filters: input.filters,
    limit: input.limit,
    columns: metadata.columns.map(({ columnName }) => columnName),
    primaryKey: metadata.primaryKey,
  };
}

function errorResult(error: unknown) {
  const outcome = toSafeDmlOutcome(error, false);
  const structuredContent: PreviewError = { code: outcome.code, message: outcome.message };
  return { content: [{ type: 'text' as const, text: outcome.message }], structuredContent, isError: true };
}

async function preview(mysql: ConnectionLayerBundle, operation: 'update' | 'delete', input: NormalizedUpdateRowsInput | NormalizedDeleteRowsInput) {
  const suppliedColumns = operation === 'update' ? Object.keys((input as NormalizedUpdateRowsInput).values) : [];
  const metadata = await validateDmlMetadata(mysql, input.target.schema, input.target.table, suppliedColumns, { operation });
  if (operation === 'update' && Object.keys((input as NormalizedUpdateRowsInput).values).some((column) => metadata.primaryKey.includes(column))) {
    throw new DmlMetadataError('Primary-key columns cannot be updated.');
  }
  const built = buildDmlPreviewStatement(statementInput(input, metadata));
  const [rows] = await mysql.query<RowDataPacket[]>({ sql: built.sql, timeout: mysql.queryTimeoutMs }, [...built.values]);
  if (!Array.isArray(rows) || rows.length > input.limit + 1) throw new DmlMetadataError('The DML preview result was invalid.');
  const response: PreviewResult = {
    operation,
    target: { schema: input.target.schema, table: input.target.table },
    matchedRows: Math.min(rows.length, input.limit),
    hasMoreMatches: rows.length > input.limit,
    countIsExact: rows.length <= input.limit,
    requestedLimit: input.limit,
  };
  return { content: [{ type: 'text' as const, text: JSON.stringify(response) }], structuredContent: response };
}

export function registerDmlPreviewTools(server: McpServer, mysql: ConnectionLayerBundle): void {
  server.registerTool(
    'preview_update_rows',
    {
      title: 'Preview a bounded MySQL update',
      description: 'Validates a bounded update and returns only its capped match count; it does not modify data.',
      inputSchema: updatePreviewSchema,
      outputSchema: previewOutputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (input) => {
      try {
        return await preview(mysql, 'update', normalizeUpdateRowsInput(input));
      } catch (error) {
        return errorResult(error);
      }
    },
  );
  server.registerTool(
    'preview_delete_rows',
    {
      title: 'Preview a bounded MySQL delete',
      description: 'Validates a bounded delete and returns only its capped match count; it does not modify data.',
      inputSchema: deletePreviewSchema,
      outputSchema: previewOutputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (input) => {
      try {
        return await preview(mysql, 'delete', normalizeDeleteRowsInput(input));
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}
