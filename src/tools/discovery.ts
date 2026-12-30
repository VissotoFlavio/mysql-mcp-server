import { randomBytes } from 'node:crypto';

import type { McpServer, StandardSchemaWithJSON } from '@modelcontextprotocol/server';

import {
  MAX_METADATA_RESULTS,
  inspectAccessibleTableRelations,
  listAccessibleSchemaPage,
  listAccessibleTablePage,
  type SchemaMetadata,
  type TableMetadata,
  type TableRelations,
} from '../db/metadata.js';
import type { ConnectionLayer } from '../db/pool.js';

const CURSOR_TTL_MS = 5 * 60 * 1000;
const MAX_CURSORS = 2048;
export const CURSOR_PATTERN = '^[0-9a-f]{64}$';

type SchemasInput = Readonly<{ cursor?: string }>;
type TablesInput = Readonly<{ schema: string; cursor?: string }>;
type RelationsInput = Readonly<{ schema: string; table: string }>;
type SchemaResult = Readonly<{ metadata: readonly SchemaMetadata[]; nextCursor: string | null }>;
type TableResult = Readonly<{ metadata: readonly TableMetadata[]; nextCursor: string | null }>;
type CursorKind = 'schemas' | 'tables' | 'objects';
type CursorState = Readonly<{ kind: CursorKind; schema?: string; after: string; expiresAt: number }>;

const cursors = new Map<string, CursorState>();

const schemasInputSchema: StandardSchemaWithJSON<SchemasInput> = {
  '~standard': {
    version: 1,
    vendor: 'mysql-mcp-server',
    validate(value: unknown) {
      return isSchemasInput(value) ? { value } : { issues: [{ message: 'cursor must be an opaque cursor returned by this server' }] };
    },
    jsonSchema: { input: () => schemasInputJsonSchema(), output: () => schemasInputJsonSchema() },
  },
};

const tablesInputSchema: StandardSchemaWithJSON<TablesInput> = {
  '~standard': {
    version: 1,
    vendor: 'mysql-mcp-server',
    validate(value: unknown) {
      return isTablesInput(value)
        ? { value }
        : {
            issues: [
              { message: 'schema must be a non-empty string with at most 64 characters and cursor must be an opaque cursor returned by this server' },
            ],
          };
    },
    jsonSchema: { input: () => tablesInputJsonSchema(), output: () => tablesInputJsonSchema() },
  },
};

export const relationsInputSchema: StandardSchemaWithJSON<RelationsInput> = {
  '~standard': {
    version: 1,
    vendor: 'mysql-mcp-server',
    validate(value: unknown) {
      return isRelationsInput(value)
        ? { value }
        : { issues: [{ message: 'schema and table must be non-empty identifiers with at most 64 characters and no control characters' }] };
    },
    jsonSchema: { input: () => relationsInputJsonSchema(), output: () => relationsInputJsonSchema() },
  },
};

const schemasOutputSchema: StandardSchemaWithJSON<SchemaResult> = {
  '~standard': {
    version: 1,
    vendor: 'mysql-mcp-server',
    validate(value: unknown) {
      return isSchemaResult(value) ? { value } : { issues: [{ message: 'metadata must contain schema names and a next cursor' }] };
    },
    jsonSchema: { input: () => schemasOutputJsonSchema(), output: () => schemasOutputJsonSchema() },
  },
};

const tablesOutputSchema: StandardSchemaWithJSON<TableResult> = {
  '~standard': {
    version: 1,
    vendor: 'mysql-mcp-server',
    validate(value: unknown) {
      return isTableResult(value) ? { value } : { issues: [{ message: 'metadata must contain table metadata and a next cursor' }] };
    },
    jsonSchema: { input: () => tablesOutputJsonSchema(), output: () => tablesOutputJsonSchema() },
  },
};

const relationsOutputSchema: StandardSchemaWithJSON<TableRelations> = {
  '~standard': {
    version: 1,
    vendor: 'mysql-mcp-server',
    validate(value: unknown) {
      return isTableRelations(value) ? { value } : { issues: [{ message: 'table relation metadata is invalid' }] };
    },
    jsonSchema: { input: () => relationsOutputJsonSchema(), output: () => relationsOutputJsonSchema() },
  },
};

function isOpaqueCursor(value: unknown): value is string {
  return typeof value === 'string' && new RegExp(CURSOR_PATTERN, 'u').test(value);
}

function isSchemasInput(value: unknown): value is SchemasInput {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const input = value as Record<string, unknown>;
  return Object.keys(input).every((key) => key === 'cursor') && (input.cursor === undefined || isOpaqueCursor(input.cursor));
}

function isTablesInput(value: unknown): value is TablesInput {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const input = value as Record<string, unknown>;
  return (
    Object.keys(input).every((key) => key === 'schema' || key === 'cursor') &&
    typeof input.schema === 'string' &&
    input.schema.length > 0 &&
    input.schema.length <= 64 &&
    (input.cursor === undefined || isOpaqueCursor(input.cursor))
  );
}

function isRelationsInput(value: unknown): value is RelationsInput {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const input = value as Record<string, unknown>;
  return Object.keys(input).length === 2 && isIdentifier(input.schema) && isIdentifier(input.table);
}

function isSchemaResult(value: unknown): value is SchemaResult {
  return hasPagedMetadata(value) && value.metadata.every((item) => hasExactStringProperties(item, ['schemaName']));
}

function isTableResult(value: unknown): value is TableResult {
  return hasPagedMetadata(value) && value.metadata.every((item) => hasExactStringProperties(item, ['schemaName', 'tableName', 'tableType']));
}

function isTableRelations(value: unknown): value is TableRelations {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const result = value as Record<string, unknown>;
  return (
    Object.keys(result).length === 3 &&
    hasExactStringProperties(result.table, ['schemaName', 'tableName', 'tableType']) &&
    Array.isArray(result.secondaryIndexes) &&
    result.secondaryIndexes.length <= MAX_METADATA_RESULTS &&
    result.secondaryIndexes.every(isSecondaryIndex) &&
    Array.isArray(result.foreignKeys) &&
    result.foreignKeys.length <= MAX_METADATA_RESULTS &&
    result.foreignKeys.every(isForeignKey)
  );
}

function isSecondaryIndex(value: unknown): boolean {
  if (!hasExactProperties(value, ['name', 'unique', 'type', 'visible', 'columns'])) return false;
  return (
    typeof value.name === 'string' &&
    typeof value.unique === 'boolean' &&
    ['BTREE', 'FULLTEXT', 'HASH', 'SPATIAL'].includes(value.type as string) &&
    typeof value.visible === 'boolean' &&
    Array.isArray(value.columns) &&
    value.columns.length <= MAX_METADATA_RESULTS &&
    value.columns.every(
      (column) =>
        hasExactProperties(column, ['columnName', 'isExpression', 'prefixLength', 'sortDirection']) &&
        (typeof column.columnName === 'string' || column.columnName === null) &&
        typeof column.isExpression === 'boolean' &&
        (Number.isSafeInteger(column.prefixLength) || column.prefixLength === null) &&
        ['ASC', 'DESC', null].includes(column.sortDirection as string | null),
    )
  );
}

function isForeignKey(value: unknown): boolean {
  if (!hasExactProperties(value, ['name', 'direction', 'source', 'target', 'columns', 'onDelete', 'onUpdate'])) return false;
  return (
    typeof value.name === 'string' &&
    ['inbound', 'outbound'].includes(value.direction as string) &&
    hasExactStringProperties(value.source, ['schemaName', 'tableName']) &&
    hasExactStringProperties(value.target, ['schemaName', 'tableName']) &&
    Array.isArray(value.columns) &&
    value.columns.length <= MAX_METADATA_RESULTS &&
    value.columns.every((column) => hasExactStringProperties(column, ['sourceColumnName', 'targetColumnName'])) &&
    ['CASCADE', 'NO ACTION', 'RESTRICT', 'SET NULL'].includes(value.onDelete as string) &&
    ['CASCADE', 'NO ACTION', 'RESTRICT', 'SET NULL'].includes(value.onUpdate as string)
  );
}

function hasPagedMetadata(value: unknown): value is Readonly<{ metadata: readonly unknown[]; nextCursor: string | null }> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const result = value as Record<string, unknown>;
  return (
    Object.keys(result).length === 2 &&
    Array.isArray(result.metadata) &&
    result.metadata.length <= MAX_METADATA_RESULTS &&
    (result.nextCursor === null || isOpaqueCursor(result.nextCursor))
  );
}

function hasExactStringProperties(value: unknown, keys: readonly string[]): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return Object.keys(item).length === keys.length && keys.every((key) => typeof item[key] === 'string');
}

function hasExactProperties(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return Object.keys(item).length === keys.length && keys.every((key) => key in item);
}

export function isIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 64 && !/[\p{Cc}\p{Cf}]/u.test(value);
}

function schemasInputJsonSchema(): Record<string, unknown> {
  return { type: 'object', additionalProperties: false, properties: { cursor: { type: 'string', pattern: CURSOR_PATTERN } } };
}

function tablesInputJsonSchema(): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['schema'],
    properties: { schema: { type: 'string', minLength: 1, maxLength: 64 }, cursor: { type: 'string', pattern: CURSOR_PATTERN } },
  };
}

function relationsInputJsonSchema(): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['schema', 'table'],
    properties: {
      schema: { type: 'string', minLength: 1, maxLength: 64, pattern: '^[^\\u0000-\\u001F\\u007F]*$' },
      table: { type: 'string', minLength: 1, maxLength: 64, pattern: '^[^\\u0000-\\u001F\\u007F]*$' },
    },
  };
}

function pagedMetadataJsonSchema(items: Record<string, unknown>): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['metadata', 'nextCursor'],
    properties: {
      metadata: { type: 'array', maxItems: MAX_METADATA_RESULTS, items },
      nextCursor: { anyOf: [{ type: 'string', pattern: CURSOR_PATTERN }, { type: 'null' }] },
    },
  };
}

function schemasOutputJsonSchema(): Record<string, unknown> {
  return pagedMetadataJsonSchema({
    type: 'object',
    additionalProperties: false,
    required: ['schemaName'],
    properties: { schemaName: { type: 'string' } },
  });
}

function tablesOutputJsonSchema(): Record<string, unknown> {
  return pagedMetadataJsonSchema({
    type: 'object',
    additionalProperties: false,
    required: ['schemaName', 'tableName', 'tableType'],
    properties: { schemaName: { type: 'string' }, tableName: { type: 'string' }, tableType: { type: 'string' } },
  });
}

function relationsOutputJsonSchema(): Record<string, unknown> {
  const tableProperties = {
    type: 'object',
    additionalProperties: false,
    required: ['schemaName', 'tableName'],
    properties: { schemaName: { type: 'string' }, tableName: { type: 'string' } },
  };
  return {
    type: 'object',
    additionalProperties: false,
    required: ['table', 'secondaryIndexes', 'foreignKeys'],
    properties: {
      table: {
        type: 'object',
        additionalProperties: false,
        required: ['schemaName', 'tableName', 'tableType'],
        properties: { schemaName: { type: 'string' }, tableName: { type: 'string' }, tableType: { type: 'string' } },
      },
      secondaryIndexes: {
        type: 'array',
        maxItems: MAX_METADATA_RESULTS,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['name', 'unique', 'type', 'visible', 'columns'],
          properties: {
            name: { type: 'string' },
            unique: { type: 'boolean' },
            type: { enum: ['BTREE', 'FULLTEXT', 'HASH', 'SPATIAL'] },
            visible: { type: 'boolean' },
            columns: {
              type: 'array',
              maxItems: MAX_METADATA_RESULTS,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['columnName', 'isExpression', 'prefixLength', 'sortDirection'],
                properties: {
                  columnName: { anyOf: [{ type: 'string' }, { type: 'null' }] },
                  isExpression: { type: 'boolean' },
                  prefixLength: { anyOf: [{ type: 'integer', minimum: 1, maximum: 3072 }, { type: 'null' }] },
                  sortDirection: { anyOf: [{ enum: ['ASC', 'DESC'] }, { type: 'null' }] },
                },
              },
            },
          },
        },
      },
      foreignKeys: {
        type: 'array',
        maxItems: MAX_METADATA_RESULTS,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['name', 'direction', 'source', 'target', 'columns', 'onDelete', 'onUpdate'],
          properties: {
            name: { type: 'string' },
            direction: { enum: ['inbound', 'outbound'] },
            source: tableProperties,
            target: tableProperties,
            columns: {
              type: 'array',
              maxItems: MAX_METADATA_RESULTS,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['sourceColumnName', 'targetColumnName'],
                properties: { sourceColumnName: { type: 'string' }, targetColumnName: { type: 'string' } },
              },
            },
            onDelete: { enum: ['CASCADE', 'NO ACTION', 'RESTRICT', 'SET NULL'] },
            onUpdate: { enum: ['CASCADE', 'NO ACTION', 'RESTRICT', 'SET NULL'] },
          },
        },
      },
    },
  };
}

function errorResult(message: string) {
  return { content: [{ type: 'text' as const, text: message }], isError: true };
}

function metadataResult<T extends object>(metadata: readonly T[], nextCursor: string | null) {
  const structuredContent = { metadata, nextCursor };
  return { content: [{ type: 'text' as const, text: JSON.stringify(structuredContent) }], structuredContent };
}

export function consumeCursor(cursor: string | undefined, kind: CursorKind, schema?: string): string | undefined | null {
  if (cursor === undefined) return undefined;
  const now = Date.now();
  for (const [token, state] of cursors) if (state.expiresAt <= now) cursors.delete(token);
  const state = cursors.get(cursor);
  if (state === undefined || state.kind !== kind || state.schema !== schema) return null;
  cursors.delete(cursor);
  return state.after;
}

export function issueCursor(kind: CursorKind, after: string, schema?: string): string {
  const now = Date.now();
  for (const [token, state] of cursors) if (state.expiresAt <= now) cursors.delete(token);
  if (cursors.size >= MAX_CURSORS) throw new Error('Cursor capacity is exhausted.');
  const cursor = randomBytes(32).toString('hex');
  cursors.set(cursor, Object.freeze({ kind, schema, after, expiresAt: now + CURSOR_TTL_MS }));
  return cursor;
}

export function registerDiscoveryTools(server: McpServer, mysql: ConnectionLayer): void {
  server.registerTool(
    'list_accessible_schemas',
    {
      title: 'List accessible schemas',
      description: 'Lists one bounded page of schemas visible to the configured MySQL account. This tool is read-only.',
      inputSchema: schemasInputSchema,
      outputSchema: schemasOutputSchema,
      annotations: { readOnlyHint: true },
    },
    async ({ cursor }) => {
      const after = consumeCursor(cursor, 'schemas');
      if (after === null) return errorResult('The requested schema page cursor is invalid or expired. Start discovery again.');
      try {
        const page = await listAccessibleSchemaPage(mysql, after);
        const last = page.metadata.at(-1);
        return metadataResult(page.metadata, page.hasMore && last !== undefined ? issueCursor('schemas', last.schemaName) : null);
      } catch {
        return errorResult('Unable to list accessible schemas. Verify the configured MySQL connection and permissions.');
      }
    },
  );

  server.registerTool(
    'list_accessible_tables',
    {
      title: 'List accessible tables',
      description: 'Lists one bounded page of tables visible to the configured MySQL account in one schema. This tool is read-only.',
      inputSchema: tablesInputSchema,
      outputSchema: tablesOutputSchema,
      annotations: { readOnlyHint: true },
    },
    async ({ schema, cursor }) => {
      const after = consumeCursor(cursor, 'tables', schema);
      if (after === null) return errorResult('The requested table page cursor is invalid or expired. Start discovery again.');
      try {
        const page = await listAccessibleTablePage(mysql, schema, after);
        const last = page.metadata.at(-1);
        return metadataResult(page.metadata, page.hasMore && last !== undefined ? issueCursor('tables', last.tableName, schema) : null);
      } catch {
        return errorResult('Unable to list accessible tables. Verify the configured MySQL connection and permissions.');
      }
    },
  );

  server.registerTool(
    'inspect_table_relations',
    {
      title: 'Inspect table indexes and foreign-key relationships',
      description:
        'Returns bounded secondary-index and inbound or outbound foreign-key metadata for one table or view visible to the configured MySQL account. It never returns index expressions, object definitions, data rows, credentials, definers, or server configuration.',
      inputSchema: relationsInputSchema,
      outputSchema: relationsOutputSchema,
      annotations: { readOnlyHint: true },
    },
    async ({ schema, table }) => {
      try {
        const relations = await inspectAccessibleTableRelations(mysql, schema, table);
        if (relations === undefined)
          return errorResult('The requested table or view was not found or is not accessible. Verify the identifiers and configured permissions.');
        return { content: [{ type: 'text' as const, text: JSON.stringify(relations) }], structuredContent: relations };
      } catch {
        return errorResult('Unable to inspect the requested table relationships. Verify the configured MySQL connection and permissions.');
      }
    },
  );
}
