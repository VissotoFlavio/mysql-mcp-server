import type { McpServer, StandardSchemaWithJSON } from '@modelcontextprotocol/server';

import type { ConnectionLayerBundle } from '../db/pool.js';
import { MAX_QUERY_RESULTS } from '../db/result-limits.js';
import { requestWriteApproval } from '../write-approval.js';

const maxLength = 65536;
const schema = () => ({
  type: 'object',
  additionalProperties: false,
  required: ['sql'],
  properties: { sql: { type: 'string', minLength: 1, maxLength } },
});
const inputSchema: StandardSchemaWithJSON<{ sql: string }> = {
  '~standard': {
    vendor: 'mysql-mcp-server',
    version: 1,
    jsonSchema: { input: schema, output: schema },
    validate(value) {
      if (
        value &&
        typeof value === 'object' &&
        'sql' in value &&
        Object.keys(value).length === 1 &&
        typeof value.sql === 'string' &&
        value.sql.trim() &&
        value.sql.length <= maxLength &&
        !value.sql.includes('\0') &&
        !/\p{Surrogate}/u.test(value.sql)
      )
        return { value: { sql: value.sql } };
      return { issues: [{ message: 'Supply one non-empty MySQL statement.' }] };
    },
  },
};

const resultSchema = () => ({
  type: 'object',
  required: ['operationId', 'columns', 'rows', 'affectedRows', 'truncated'],
  properties: {
    operationId: { type: 'string' },
    columns: { type: 'array', items: { type: 'string' } },
    rows: { type: 'array', maxItems: MAX_QUERY_RESULTS, items: { type: 'array' } },
    affectedRows: { type: 'number' },
    insertId: { type: 'string' },
    truncated: { type: 'boolean' },
  },
});
const outputSchema: StandardSchemaWithJSON<Record<string, unknown>> = {
  '~standard': {
    vendor: 'mysql-mcp-server',
    version: 1,
    jsonSchema: { input: resultSchema, output: resultSchema },
    validate(value) {
      if (
        value &&
        typeof value === 'object' &&
        'rows' in value &&
        Array.isArray(value.rows) &&
        value.rows.length <= MAX_QUERY_RESULTS &&
        'columns' in value &&
        Array.isArray(value.columns) &&
        'operationId' in value &&
        typeof value.operationId === 'string' &&
        'affectedRows' in value &&
        typeof value.affectedRows === 'number' &&
        'truncated' in value &&
        typeof value.truncated === 'boolean'
      )
        return { value: value as Record<string, unknown> };
      return { issues: [{ message: 'Invalid MySQL response.' }] };
    },
  },
};

export function registerExecuteSqlTool(server: McpServer, mysql: ConnectionLayerBundle) {
  server.registerTool(
    'execute_sql',
    {
      title: 'Run one MySQL statement with user approval',
      description:
        'Run one SQL statement verbatim, including UPDATE or DELETE without WHERE or LIMIT. Asks even for reads unless the user approved this context window. Uses an isolated session. Never include credentials.',
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async (input, ctx) => {
      const approval = requestWriteApproval(server, ctx, 'execute_sql', input);
      if (approval) return approval;
      try {
        const structuredContent = await mysql.executeApprovedSql(input.sql);
        return { structuredContent, content: [{ type: 'text', text: JSON.stringify(structuredContent) }] };
      } catch {
        return {
          isError: true,
          content: [{ type: 'text', text: 'MySQL statement failed or outcome unknown. Verify state before retrying.' }],
          structuredContent: { code: 'MYSQL_SQL_OUTCOME_UNKNOWN', retryAdvice: 'VERIFY_STATE_BEFORE_RETRYING' },
        };
      }
    },
  );
}
