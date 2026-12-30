import type { McpServer, StandardSchemaWithJSON } from '@modelcontextprotocol/server';

import type { ConnectionLayer } from '../db/pool.js';

import { count, inspect, invalid, numeric, output, shape, type Row } from './diagnostic-contract.js';
import { isIdentifier, relationsInputSchema } from './discovery.js';

// Keep functional parts in sequence without fetching the expression. A sentinel
// row prevents a partial catalog from being mistaken for missing coverage.
const catalogSql = `SELECT * FROM (
  SELECT c.COLUMN_NAME AS columnName, c.DATA_TYPE AS dataType, NULL AS indexName,
    NULL AS seq, NULL AS prefixLength, NULL AS directionCode, NULL AS indexType, NULL AS nonUnique, NULL AS visibility
  FROM information_schema.COLUMNS c JOIN information_schema.TABLES t
    ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME
  WHERE c.TABLE_SCHEMA = ? AND c.TABLE_NAME = ? AND t.TABLE_TYPE = 'BASE TABLE'
  UNION ALL
  SELECT COLUMN_NAME, NULL, INDEX_NAME, SEQ_IN_INDEX, SUB_PART, COLLATION, INDEX_TYPE, NON_UNIQUE, IS_VISIBLE
  FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
) AS catalogRows ORDER BY indexName, seq LIMIT 2049`;

type Part = { column: string | null; prefix: number | null; direction: 'A' | 'D' | null };
type Index = { name: string; unique: boolean; visible: boolean; type: string; parts: Part[] };
type Catalog = { columns: Map<string, string>; indexes: Index[] };

function catalog(rows: Row[]): Catalog {
  if (rows.length > 2048) invalid();
  const columns = new Map<string, string>();
  const indexes = new Map<string, Index>();
  for (const row of rows) {
    const { columnName, indexName, dataType, indexType, visibility, directionCode } = row;
    if (indexName === null) {
      if (!isIdentifier(columnName) || columns.has(columnName) || typeof dataType !== 'string' || !/^[a-z]+$/u.test(dataType)) invalid();
      columns.set(columnName, dataType);
      continue;
    }
    if (!isIdentifier(indexName) || typeof indexType !== 'string' || !['BTREE', 'HASH', 'FULLTEXT', 'RTREE', 'SPATIAL'].includes(indexType))
      invalid();
    if (visibility !== 'YES' && visibility !== 'NO') invalid();
    if (directionCode !== null && directionCode !== 'A' && directionCode !== 'D') invalid();
    if (columnName !== null && !isIdentifier(columnName)) invalid();
    const flag = count(row.nonUnique);
    if (flag > 1) invalid();
    const unique = flag === 0;
    const visible = visibility === 'YES';
    const idx: Index = indexes.get(indexName) ?? { name: indexName, unique, visible, type: indexType, parts: [] };
    if (
      idx.type !== indexType ||
      idx.unique !== unique ||
      idx.visible !== visible ||
      count(row.seq) !== idx.parts.length + 1 ||
      idx.parts.length >= 16
    )
      invalid();
    const prefix = row.prefixLength === null ? null : count(row.prefixLength);
    if (prefix === 0) invalid();
    idx.parts.push({ column: columnName, prefix, direction: directionCode });
    indexes.set(indexName, idx);
  }
  if (!columns.size || indexes.size > 65) invalid();
  for (const index of indexes.values()) {
    if (index.parts.some((part) => part.column !== null && !columns.has(part.column))) invalid();
  }
  return { columns, indexes: [...indexes.values()] };
}

const identifier = { type: 'string', minLength: 1, maxLength: 64 };
const findings = ['DUPLICATE', 'LEFT_PREFIX'] as const;
const analysisOutput = output({
  hasPrimaryKey: { type: 'boolean' },
  indexCount: numeric,
  excludedIndexes: numeric,
  findings: { type: 'array', maxItems: 50, items: shape({ kind: { enum: findings }, index: identifier, otherIndex: identifier }) },
  hasMore: { type: 'boolean' },
});

function analyze({ indexes }: Catalog) {
  const eligible = indexes.filter((i) => i.visible && i.type === 'BTREE' && i.parts.every((p) => p.column !== null && p.direction !== null));
  const matches: Row[] = [];
  for (const [i, a] of eligible.entries()) {
    for (const b of eligible.slice(i + 1)) {
      const [short, long] = a.parts.length <= b.parts.length ? [a, b] : [b, a];
      if (
        !short.parts.every(
          (part, j) => part.column === long.parts[j].column && part.direction === long.parts[j].direction && part.prefix === long.parts[j].prefix,
        )
      )
        continue;
      const equal = short.parts.length === long.parts.length;
      // A longer key cannot enforce uniqueness of its left prefix.
      if (equal ? short.unique !== long.unique : short.unique) continue;
      matches.push({ kind: equal ? 'DUPLICATE' : 'LEFT_PREFIX', index: short.name, otherIndex: long.name });
      if (matches.length > 50) break;
    }
    if (matches.length > 50) break;
  }
  return {
    hasPrimaryKey: indexes.some((i) => i.name === 'PRIMARY'),
    indexCount: indexes.length,
    excludedIndexes: indexes.length - eligible.length,
    findings: matches.slice(0, 50),
    hasMore: matches.length > 50,
  };
}

type Lookup = { schema: string; table: string; columns: string[] };
const columnList = { type: 'array', items: identifier, maxItems: 16, uniqueItems: true };
const lookupSchema = () => shape({ schema: identifier, table: identifier, columns: { ...columnList, minItems: 1 } });
const lookupInput: StandardSchemaWithJSON<Lookup> = {
  '~standard': {
    version: 1,
    vendor: 'mysql-mcp-server',
    validate(value) {
      const issue = { issues: [{ message: 'Expected a table and 1 to 16 distinct lookup columns.' }] };
      if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 3) return issue;
      const { schema, table, columns } = value as Lookup;
      if (
        !isIdentifier(schema) ||
        !isIdentifier(table) ||
        !Array.isArray(columns) ||
        columns.length < 1 ||
        columns.length > 16 ||
        !Array.from(columns).every(isIdentifier) ||
        new Set(columns.map((c) => c.toLowerCase())).size !== columns.length
      )
        return issue;
      return { value: { schema, table, columns } };
    },
    jsonSchema: { input: lookupSchema, output: lookupSchema },
  },
};
const recommendationOutput = output({
  action: { enum: ['COVERED', 'REVIEW_INVISIBLE_INDEX', 'REVIEW_COLUMN_TYPES', 'CONSIDER_BTREE'] },
  matchingIndex: { anyOf: [identifier, { type: 'null' }] },
  candidateColumns: columnList,
  matchedPrefix: numeric,
});

function recommend({ columns, indexes }: Catalog, requested: string[]) {
  if (requested.some((c) => !columns.has(c))) invalid();
  let matchedPrefix = 0;
  let hidden: string | null = null;
  for (const index of indexes) {
    if (index.type !== 'BTREE') continue;
    let length = 0;
    while (length < requested.length && index.parts[length]?.column === requested[length] && index.parts[length].prefix === null) length++;
    if (index.visible) matchedPrefix = Math.max(matchedPrefix, length);
    if (length === requested.length) {
      if (index.visible) return { action: 'COVERED', matchingIndex: index.name, candidateColumns: [], matchedPrefix };
      hidden = index.name;
    }
  }
  if (hidden) return { action: 'REVIEW_INVISIBLE_INDEX', matchingIndex: hidden, candidateColumns: [], matchedPrefix };
  const supported = requested.every((c) =>
    /^(?:tinyint|smallint|mediumint|int|bigint|decimal|float|double|date|datetime|timestamp|time|year|char|varchar|binary|varbinary|enum|set|bit)$/u.test(
      columns.get(c) ?? '',
    ),
  );
  return {
    action: supported ? 'CONSIDER_BTREE' : 'REVIEW_COLUMN_TYPES',
    matchingIndex: null,
    candidateColumns: supported ? requested : [],
    matchedPrefix,
  };
}

export function registerIndexAnalysisTools(server: McpServer, mysql: ConnectionLayer) {
  const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
  server.registerTool(
    'analyze_table_indexes',
    {
      description:
        'Review visible B-tree duplicates and left prefixes and check for a visible primary key. Findings alone never justify dropping an index.',
      inputSchema: relationsInputSchema,
      outputSchema: analysisOutput,
      annotations,
    },
    async ({ schema, table }) => inspect(mysql, catalogSql, (rows) => analyze(catalog(rows)), [schema, table, schema, table]),
  );
  server.registerTool(
    'recommend_table_indexes',
    {
      description:
        'Check ordered equality lookup columns against B-tree prefixes. Returns review guidance only. Use exact column names and verify plans and key lengths before changes.',
      inputSchema: lookupInput,
      outputSchema: recommendationOutput,
      annotations,
    },
    async ({ schema, table, columns }) => inspect(mysql, catalogSql, (rows) => recommend(catalog(rows), columns), [schema, table, schema, table]),
  );
}
