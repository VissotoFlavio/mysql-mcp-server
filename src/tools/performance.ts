import type { McpServer } from '@modelcontextprotocol/server';
import type { RowDataPacket } from 'mysql2';

import type { ConnectionLayer } from '../db/pool.js';
import { MAX_QUERY_RESULTS } from '../db/result-limits.js';
import { assertBoundedSelectSql } from '../db/sql-policy.js';

import { count, inspect, invalid, noArguments, nullable, numeric, output, shape, type Row } from './diagnostic-contract.js';
import { registerIndexAnalysisTools } from './index-analysis.js';
import { errorResult, queryError, queryInputSchema } from './query.js';

const advice = {
  FULL_TABLE_SCAN: 'REVIEW_FILTER_AND_JOIN_INDEXES',
  FULL_INDEX_SCAN: 'CHECK_INDEX_SELECTIVITY',
  NO_INDEX_SELECTED: 'CHECK_USABLE_KEYS',
  FILESORT: 'REVIEW_ORDER_BY',
  TEMPORARY_TABLE: 'REVIEW_GROUPING_AND_DISTINCT',
  HIGH_ROW_ESTIMATE: 'CHECK_PREDICATE_SELECTIVITY',
} as const;
type Finding = keyof typeof advice;
const planOutput = output({
  risk: { enum: ['LOW', 'MEDIUM', 'HIGH'] },
  steps: {
    type: 'array',
    minItems: 1,
    maxItems: MAX_QUERY_RESULTS,
    items: shape({
      position: numeric,
      estimatedRows: nullable,
      findings: { type: 'array', maxItems: Object.keys(advice).length, items: { enum: Object.keys(advice) } },
    }),
  },
  recommendations: { type: 'array', maxItems: Object.keys(advice).length, items: { enum: Object.values(advice) } },
});

function plan(rows: Row[]) {
  if (!Array.isArray(rows) || !rows.length || rows.length > MAX_QUERY_RESULTS) invalid();
  const recommendations = new Set<string>();
  let high = false;
  const steps = rows.map((row, i) => {
    const { type, Extra, key } = row;
    if ((type !== null && typeof type !== 'string') || (Extra !== null && typeof Extra !== 'string') || (key !== null && typeof key !== 'string'))
      invalid();
    const estimatedRows = row.rows === null ? null : count(typeof row.rows === 'bigint' ? String(row.rows) : row.rows);
    const findings: Finding[] = [];
    if (type === 'ALL') findings.push('FULL_TABLE_SCAN');
    if (type === 'index') findings.push('FULL_INDEX_SCAN');
    if (type === 'ALL' && key === null) findings.push('NO_INDEX_SELECTED');
    if (Extra?.includes('Using filesort')) findings.push('FILESORT');
    if (Extra?.includes('Using temporary')) findings.push('TEMPORARY_TABLE');
    if (estimatedRows !== null && estimatedRows >= 10000) {
      findings.push('HIGH_ROW_ESTIMATE');
      high ||= type === 'ALL' || type === 'index';
    }
    for (const finding of findings) recommendations.add(advice[finding]);
    return { position: i + 1, estimatedRows, findings };
  });
  return { risk: high ? 'HIGH' : recommendations.size ? 'MEDIUM' : 'LOW', steps, recommendations: [...recommendations] };
}

// Timer values are picoseconds. Convert on the server to avoid JS precision loss.
const expensiveSql = `SELECT DIGEST AS fingerprint, COUNT_STAR AS executions,
  SUM_TIMER_WAIT DIV 1000000000 AS totalMs, AVG_TIMER_WAIT DIV 1000000000 AS averageMs,
  MAX_TIMER_WAIT DIV 1000000000 AS maximumMs, SUM_ROWS_EXAMINED AS rowsExamined,
  SUM_NO_INDEX_USED AS noIndexExecutions, SUM_CREATED_TMP_DISK_TABLES AS diskTemporaryTables
  FROM performance_schema.events_statements_summary_by_digest
  WHERE SCHEMA_NAME = DATABASE() AND DIGEST IS NOT NULL AND COUNT_STAR > 0
  ORDER BY SUM_TIMER_WAIT DESC, DIGEST LIMIT 21`;
const metrics = ['executions', 'totalMs', 'averageMs', 'maximumMs', 'rowsExamined', 'noIndexExecutions', 'diskTemporaryTables'];
const digestPattern = '^[0-9a-fA-F]{64}$';
const expensiveOutput = output({
  items: {
    type: 'array',
    maxItems: 20,
    items: shape({ fingerprint: { type: 'string', pattern: digestPattern }, ...Object.fromEntries(metrics.map((k) => [k, numeric])) }),
  },
  hasMore: { type: 'boolean' },
});

function expensive(rows: Row[]) {
  if (rows.length > 21) invalid();
  const items = rows.slice(0, 20).map((row) => {
    const { fingerprint } = row;
    if (typeof fingerprint !== 'string' || !new RegExp(digestPattern, 'u').test(fingerprint)) invalid();
    return { fingerprint, ...Object.fromEntries(metrics.map((k) => [k, count(row[k])])) };
  });
  return { items, hasMore: rows.length > 20 };
}

export function registerPerformanceTools(server: McpServer, mysql: ConnectionLayer) {
  const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
  server.registerTool(
    'analyze_query_performance',
    {
      description:
        'Interpret traditional EXPLAIN for a bounded SELECT. Returns per-step estimates, scan and sort flags, and heuristic guidance without executing EXPLAIN ANALYZE.',
      inputSchema: queryInputSchema,
      outputSchema: planOutput,
      annotations,
    },
    async ({ sql, parameters }) => {
      try {
        assertBoundedSelectSql(sql, MAX_QUERY_RESULTS);
        const [rows] = await mysql.query<RowDataPacket[]>({ ...mysql.queryOptions(), sql: `EXPLAIN ${sql}` }, [...parameters]);
        const structuredContent = plan(rows);
        return { structuredContent, content: [{ type: 'text' as const, text: JSON.stringify(structuredContent) }] };
      } catch (error) {
        return errorResult(queryError(error));
      }
    },
  );
  server.registerTool(
    'inspect_expensive_queries',
    {
      description:
        'Top 20 statement digests by cumulative latency for the configured schema. Includes all statement types, with integer millisecond timings and no SQL samples.',
      inputSchema: noArguments,
      outputSchema: expensiveOutput,
      annotations,
    },
    async () => inspect(mysql, expensiveSql, expensive),
  );
  registerIndexAnalysisTools(server, mysql);
}
