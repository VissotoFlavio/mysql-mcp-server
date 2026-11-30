import { randomBytes } from 'node:crypto';

import type { McpServer, StandardSchemaWithJSON } from '@modelcontextprotocol/server';

import { MAX_METADATA_RESULTS, listAccessibleSchemaPage, listAccessibleTablePage, type SchemaMetadata, type TableMetadata } from '../db/metadata.js';
import type { ConnectionLayer } from '../db/pool.js';

const CURSOR_TTL_MS = 5 * 60 * 1000;
const MAX_CURSORS = 2048;
const CURSOR_PATTERN = '^[0-9a-f]{64}$';

type SchemasInput = Readonly<{ cursor?: string }>;
type TablesInput = Readonly<{ schema: string; cursor?: string }>;
type SchemaResult = Readonly<{ metadata: readonly SchemaMetadata[]; nextCursor: string | null }>;
type TableResult = Readonly<{ metadata: readonly TableMetadata[]; nextCursor: string | null }>;
type CursorKind = 'schemas' | 'tables';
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

function isSchemaResult(value: unknown): value is SchemaResult {
  return hasPagedMetadata(value) && value.metadata.every((item) => hasExactStringProperties(item, ['schemaName']));
}

function isTableResult(value: unknown): value is TableResult {
  return hasPagedMetadata(value) && value.metadata.every((item) => hasExactStringProperties(item, ['schemaName', 'tableName', 'tableType']));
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

function errorResult(message: string) {
  return { content: [{ type: 'text' as const, text: message }], isError: true };
}

function metadataResult<T extends object>(metadata: readonly T[], nextCursor: string | null) {
  const structuredContent = { metadata, nextCursor };
  return { content: [{ type: 'text' as const, text: JSON.stringify(structuredContent) }], structuredContent };
}

function consumeCursor(cursor: string | undefined, kind: CursorKind, schema?: string): string | undefined | null {
  if (cursor === undefined) return undefined;
  const now = Date.now();
  for (const [token, state] of cursors) if (state.expiresAt <= now) cursors.delete(token);
  const state = cursors.get(cursor);
  if (state === undefined || state.kind !== kind || state.schema !== schema) return null;
  cursors.delete(cursor);
  return state.after;
}

function issueCursor(kind: CursorKind, after: string, schema?: string): string {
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
}
