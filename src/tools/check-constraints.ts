import type { McpServer, StandardSchemaWithJSON } from '@modelcontextprotocol/server';

import { checkList, checkListSql } from '../db/check-metadata.js';
import { toSafeDdlOutcome } from '../db/ddl-audit.js';
import { wasDdlSubmitted, type ConnectionLayerBundle } from '../db/pool.js';
import { requestWriteApproval } from '../write-approval.js';

import { normalizeCheck, type CheckOperation } from './add-check-constraint-input.js';
import { inspect, output, shape, numeric } from './diagnostic-contract.js';
import { relationsInputSchema } from './discovery.js';

const identifier = { type: 'string', minLength: 1, maxLength: 64 };
const target = { schema: identifier, table: identifier, constraint: identifier };
function checkInput(operation: CheckOperation): StandardSchemaWithJSON<ReturnType<typeof normalizeCheck>> {
  const schema = () =>
    shape({
      ...target,
      reason: { type: 'string', minLength: 1, maxLength: 500 },
      ...(operation === 'alter_table_add_check_constraint'
        ? {
            predicate: shape({
              column: identifier,
              operator: { enum: ['gte', 'lte'] },
              value: { type: 'integer', minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER },
            }),
          }
        : {}),
    });
  return {
    '~standard': {
      version: 1,
      vendor: 'mysql-mcp-server',
      validate(value) {
        try {
          return { value: normalizeCheck(operation, value) };
        } catch {
          return { issues: [{ message: 'Invalid structured CHECK request.' }] };
        }
      },
      jsonSchema: { input: schema, output: schema },
    },
  };
}

export function registerCheckConstraintTools(server: McpServer, mysql: ConnectionLayerBundle) {
  server.registerTool(
    'inspect_check_constraints',
    {
      description: 'List up to 100 CHECK constraint names and enforcement flags on a visible base table. No expressions or rows.',
      inputSchema: relationsInputSchema,
      outputSchema: output({
        items: { type: 'array', maxItems: 100, items: shape({ name: identifier, enforced: { type: 'boolean' } }) },
        hasMore: { type: 'boolean' },
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ schema, table }) => inspect(mysql, checkListSql, (rows) => checkList(rows, table), [schema, table]),
  );
  for (const operation of ['alter_table_add_check_constraint', 'alter_table_drop_check_constraint'] as const) {
    server.registerTool(
      operation,
      {
        description:
          operation === 'alter_table_add_check_constraint'
            ? 'Add an enforced CHECK comparing one integer column to a safe integer using gte or lte. Existing rows may be scanned. Requires approval.'
            : 'Drop one named CHECK on an existing base table. This removes a data integrity rule and requires approval.',
        inputSchema: checkInput(operation),
        outputSchema: output({ operation: { const: operation }, operationId: { type: 'string' }, target: shape(target), warnings: numeric }),
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      },
      async (input, ctx) => {
        const approval = requestWriteApproval(server, ctx, operation, input);
        if (approval) return approval;
        try {
          const [result, operationId] = await mysql.ddl.executeCheckConstraint(operation, input);
          const { schema, table, constraint } = input;
          const structuredContent = { operation, operationId, target: { schema, table, constraint }, warnings: result.warningStatus };
          return { structuredContent, content: [{ type: 'text' as const, text: JSON.stringify(structuredContent) }] };
        } catch (error) {
          const { code, message, retryAdvice } = toSafeDdlOutcome(error, wasDdlSubmitted(error));
          return {
            isError: true,
            structuredContent: { code, message, ...(retryAdvice ? { retryAdvice } : {}) },
            content: [{ type: 'text' as const, text: message }],
          };
        }
      },
    );
  }
}
