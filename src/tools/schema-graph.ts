import type { McpServer, StandardSchemaWithJSON } from '@modelcontextprotocol/server';

import type { ConnectionLayer } from '../db/pool.js';

import { count, inspect, invalid, output, shape, type Row } from './diagnostic-contract.js';
import { isIdentifier } from './discovery.js';

type GraphInput = { schema: string; rootTable?: string; depth?: number };
type Edge = { name: string; source: string; target: string; columns: { source: string; target: string }[] };
const identifier = { type: 'string', minLength: 1, maxLength: 64 };
const properties = { schema: identifier, rootTable: identifier, depth: { type: 'integer', minimum: 0, maximum: 5 } };
const schema = () => ({ type: 'object', additionalProperties: false, required: ['schema'], properties, dependentRequired: { depth: ['rootTable'] } });
const graphInput: StandardSchemaWithJSON<GraphInput> = {
  '~standard': {
    version: 1,
    vendor: 'mysql-mcp-server',
    validate(value) {
      const issue = { issues: [{ message: 'Provide schema, optional rootTable and depth from 0 to 5 only with a root.' }] };
      if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some((key) => !Object.hasOwn(properties, key)))
        return issue;
      const args = value as GraphInput;
      if (!isIdentifier(args.schema) || (args.rootTable !== undefined && !isIdentifier(args.rootTable))) return issue;
      if (args.depth !== undefined && (args.rootTable === undefined || !Number.isInteger(args.depth) || args.depth < 0 || args.depth > 5))
        return issue;
      return { value: args };
    },
    jsonSchema: { input: schema, output: schema },
  },
};
const graphOutput = output({
  nodes: { type: 'array', maxItems: 100, items: identifier },
  edges: {
    type: 'array',
    maxItems: 100,
    items: shape({
      name: identifier,
      source: identifier,
      target: identifier,
      columns: { type: 'array', minItems: 1, maxItems: 16, items: shape({ source: identifier, target: identifier }) },
    }),
  },
  truncated: { type: 'boolean' },
});

const graphSql = `SELECT t.TABLE_NAME AS sourceTable, k.CONSTRAINT_NAME AS constraintName,
 k.REFERENCED_TABLE_NAME AS targetTable, k.COLUMN_NAME AS sourceColumn,
 k.REFERENCED_COLUMN_NAME AS targetColumn, k.ORDINAL_POSITION AS ordinalPosition
 FROM information_schema.TABLES t LEFT JOIN information_schema.KEY_COLUMN_USAGE k
 ON k.TABLE_SCHEMA = t.TABLE_SCHEMA AND k.TABLE_NAME = t.TABLE_NAME AND k.REFERENCED_TABLE_SCHEMA = t.TABLE_SCHEMA
 WHERE t.TABLE_SCHEMA = ? AND t.TABLE_TYPE = 'BASE TABLE'
 ORDER BY HEX(t.TABLE_NAME), HEX(k.CONSTRAINT_NAME), k.ORDINAL_POSITION LIMIT 2049`;

function graph(rows: Row[], { rootTable, depth = 1 }: GraphInput) {
  // Reject the sentinel rather than returning an incomplete composite constraint.
  if (rows.length > 2048) invalid();
  const tables = new Set<string>();
  const keys = new Map<string, Edge>();
  for (const { sourceTable, targetTable, constraintName, sourceColumn, targetColumn, ordinalPosition } of rows) {
    if (!isIdentifier(sourceTable)) invalid();
    tables.add(sourceTable);
    if (constraintName === null) {
      if ([targetTable, sourceColumn, targetColumn, ordinalPosition].some((value) => value !== null)) invalid();
      continue;
    }
    if (!isIdentifier(constraintName) || !isIdentifier(targetTable) || !isIdentifier(sourceColumn) || !isIdentifier(targetColumn)) invalid();
    const key = JSON.stringify([sourceTable, constraintName]);
    const edge: Edge = keys.get(key) ?? { name: constraintName, source: sourceTable, target: targetTable, columns: [] };
    if (edge.target !== targetTable || edge.columns.length >= 16 || count(ordinalPosition) !== edge.columns.length + 1) invalid();
    edge.columns.push({ source: sourceColumn, target: targetColumn });
    keys.set(key, edge);
  }
  const adjacency = new Map<string, Set<string>>();
  for (const table of tables) adjacency.set(table, new Set());
  for (const { source, target } of keys.values()) {
    if (!tables.has(target)) continue;
    adjacency.get(source)?.add(target);
    adjacency.get(target)?.add(source);
  }
  // Breadth-first selection follows both directions; output retains FK direction.
  const selected = new Set<string>();
  if (rootTable !== undefined) {
    if (!tables.has(rootTable)) invalid();
    selected.add(rootTable);
    let frontier = [rootTable];
    for (let level = 0; level < depth; level++) {
      const next: string[] = [];
      for (const table of frontier)
        for (const neighbor of adjacency.get(table) ?? []) {
          if (selected.has(neighbor)) continue;
          selected.add(neighbor);
          next.push(neighbor);
        }
      frontier = next;
    }
  } else for (const table of tables) selected.add(table);
  const nodes = [...selected].slice(0, 100);
  const included = new Set(nodes);
  const edges: Edge[] = [];
  let mappings = 0;
  let truncated = selected.size > nodes.length;
  for (const edge of keys.values()) {
    if (!included.has(edge.source) || !included.has(edge.target)) continue;
    if (edges.length === 100 || mappings + edge.columns.length > 256) {
      truncated = true;
      break;
    }
    edges.push(edge);
    mappings += edge.columns.length;
  }
  return { nodes, edges, truncated };
}

export function registerSchemaGraph(server: McpServer, mysql: ConnectionLayer) {
  server.registerTool(
    'get_schema_graph',
    {
      description:
        'Map visible base tables and same-schema foreign keys. With rootTable, follow both directions up to depth 0–5 (default 1). Edges point from child to parent.',
      inputSchema: graphInput,
      outputSchema: graphOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (args) => inspect(mysql, graphSql, (rows) => graph(rows, args), [args.schema]),
  );
}
