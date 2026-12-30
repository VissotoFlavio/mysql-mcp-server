import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { connect, createApplication, toolText } from './read-only-client.js';

const target = { schema: 'catalog', table: 'records' };
const select = { sql: 'SELECT id FROM records WHERE id = ? LIMIT 10', parameters: ['secret'] };
const columns = ['id', 'code', 'label'].map((columnName) => ({ indexName: null, columnName, dataType: 'int' }));
function part(indexName: string, columnName: string | null, seq = 1, options = {}) {
  return { indexName, columnName, seq, prefixLength: null, directionCode: 'A', indexType: 'BTREE', nonUnique: 1, visibility: 'YES', ...options };
}

async function setup(t: TestContext) {
  const calls: { sql: string; timeout: number; values: unknown }[] = [];
  let rows: unknown[] = [];
  const client = await connect(
    createApplication(async (options, values) => {
      calls.push({ ...(options as { sql: string; timeout: number }), values });
      return [rows, []];
    }),
  );
  t.after(() => client.close());
  async function request(name: string, args: object, data: unknown[] = []) {
    rows = data;
    const response = await client.request('tools/call', { name, arguments: args });
    assert.doesNotMatch(JSON.stringify(response), /secret/u);
    return response;
  }
  async function run(name: string, args: object, data: unknown[]) {
    const response = await request(name, args, data);
    assert(!response.result?.isError, toolText(response));
    const result = JSON.parse(toolText(response));
    assert.deepEqual(response.result?.structuredContent, result);
    return result;
  }
  return { calls, run, request, client };
}

test('advertises all four performance tools with read-only annotations and output schemas', async (t) => {
  const { client } = await setup(t);
  const response = await client.request('tools/list', {});
  const tools = response.result?.tools as { name: string; annotations: { readOnlyHint: boolean }; outputSchema: unknown }[];
  for (const name of ['analyze_query_performance', 'analyze_table_indexes', 'recommend_table_indexes', 'inspect_expensive_queries']) {
    const tool = tools.find((entry) => entry.name === name);
    assert(tool?.annotations.readOnlyHint && tool.outputSchema);
  }
});

test('uses only bounded EXPLAIN and derives estimates, scans and distinct recommendations without returning raw details', async (t) => {
  const { calls, run } = await setup(t);
  const row = { type: 'ALL', key: null, Extra: 'Using filesort; Using temporary; secret', rows: '10000', table: 'secret' };
  const result = await run('analyze_query_performance', select, [row, { ...row, type: 'index', key: 'secret', rows: 2n }]);
  assert.equal(result.risk, 'HIGH');
  assert.deepEqual(result.steps[0], {
    position: 1,
    estimatedRows: 10000,
    findings: ['FULL_TABLE_SCAN', 'NO_INDEX_SELECTED', 'FILESORT', 'TEMPORARY_TABLE', 'HIGH_ROW_ESTIMATE'],
  });
  assert(result.steps[1].findings.includes('FULL_INDEX_SCAN'));
  assert.equal(result.recommendations.length, 6);
  assert.deepEqual(calls, [{ sql: 'EXPLAIN ' + select.sql, timeout: 30000, values: select.parameters }]);
  const indexed = await run('analyze_query_performance', select, [{ type: 'const', key: 'secret', Extra: null, rows: 1 }]);
  assert.equal(indexed.risk, 'LOW');
  const medium = await run('analyze_query_performance', select, [{ ...row, rows: 9999 }]);
  assert.equal(medium.risk, 'MEDIUM');
});

test('rejects invalid plans, unsafe queries, oversized metadata and unrecognized digest values', async (t) => {
  const { calls, request } = await setup(t);
  for (const sql of [
    'DELETE FROM records',
    'SELECT id FROM records',
    'SELECT id FROM records LIMIT 101',
    'SELECT 1; SELECT 2',
    'SELECT id FROM records LIMIT 1 FOR UPDATE',
  ]) {
    const response = await request('analyze_query_performance', { sql, parameters: [] });
    assert.equal(response.result?.isError, true);
  }
  for (const [name, args] of [
    ['recommend_table_indexes', { ...target, columns: [] }],
    ['recommend_table_indexes', { ...target, columns: ['id', 'ID'] }],
    ['recommend_table_indexes', { ...target, columns: Array(17).fill('id') }],
    ['inspect_expensive_queries', { sql: 'SELECT 1' }],
  ] as const) {
    const response = await request(name, args);
    assert(!response.result || response.result.isError);
  }
  assert.equal(calls.length, 0);
  for (const data of [[], [{ EXPLAIN: 'secret' }], Array(101).fill({ type: 'ALL', key: null, rows: 1, Extra: null })]) {
    assert.equal((await request('analyze_query_performance', select, data)).result?.isError, true);
  }
  for (const data of [
    [],
    Array(2049).fill(columns[0]),
    [...columns, part('idx', 'id', 2)],
    [...columns, part('idx', 'id', 1, { visibility: 'secret' })],
  ]) {
    assert.equal((await request('analyze_table_indexes', target, data)).result?.isError, true);
  }
  assert.equal((await request('recommend_table_indexes', { ...target, columns: ['missing'] }, columns)).result?.isError, true);
  assert.equal((await request('inspect_expensive_queries', {}, [{ fingerprint: 'secret' }])).result?.isError, true);
});

test('distinguishes duplicate keys, unique constraints, direction, prefixes and excluded indexes', async (t) => {
  const { run, calls } = await setup(t);
  const result = await run('analyze_table_indexes', target, [
    ...columns,
    part('PRIMARY', 'id', 1, { nonUnique: '0' }),
    part('long', 'id'),
    part('long', 'code', 2),
    part('a', 'code'),
    part('b', 'code'),
    part('c', 'code', 1, { prefixLength: 5 }),
    part('d', 'code', 1, { directionCode: 'D' }),
    part('hidden', 'code', 1, { visibility: 'NO' }),
    part('expr', null),
    part('hash', 'id', 1, { indexType: 'HASH' }),
    part('short', 'id'),
  ]);
  assert.equal(result.hasPrimaryKey, true);
  assert.equal(result.excludedIndexes, 3);
  assert.deepEqual(result.findings, [
    { kind: 'LEFT_PREFIX', index: 'short', otherIndex: 'long' },
    { kind: 'DUPLICATE', index: 'a', otherIndex: 'b' },
  ]);
  assert.deepEqual(calls[0].values, ['catalog', 'records', 'catalog', 'records']);
  assert.match(calls[0].sql, /LIMIT 2049$/u);
  assert.doesNotMatch(calls[0].sql, /EXPRESSION|records/iu);
  const many = await run('analyze_table_indexes', target, [...columns, ...Array.from({ length: 12 }, (_, i) => part('k' + i, 'code'))]);
  assert.equal(many.hasPrimaryKey, false);
  assert.equal(many.findings.length, 50);
  assert(many.hasMore);
});

test('recommends ordered lookup keys only when visible or hidden full-column prefixes do not already match', async (t) => {
  const { run } = await setup(t);
  const rows = [...columns, part('pair', 'id'), part('pair', 'code', 2), part('hidden', 'label', 1, { visibility: 'NO' })];
  const lookup = (keys: string[], data: unknown[] = rows) => run('recommend_table_indexes', { ...target, columns: keys }, data);
  assert.equal((await lookup(['id'])).action, 'COVERED');
  assert.equal((await lookup(['label'])).action, 'REVIEW_INVISIBLE_INDEX');
  assert.equal((await lookup(['code', 'id'])).action, 'CONSIDER_BTREE');
  assert.deepEqual(await lookup(['id', 'label']), {
    action: 'CONSIDER_BTREE',
    matchingIndex: null,
    candidateColumns: ['id', 'label'],
    matchedPrefix: 1,
  });
  assert.equal((await lookup(['id'], [{ ...columns[0], dataType: 'text' }])).action, 'REVIEW_COLUMN_TYPES');
});

test('ranks only the current schema by cumulative wait and caps output without SQL or samples', async (t) => {
  const { calls, run } = await setup(t);
  const row = {
    fingerprint: 'a'.repeat(64),
    executions: '2',
    totalMs: '50',
    averageMs: 25,
    maximumMs: 40,
    rowsExamined: 500,
    noIndexExecutions: 1,
    diskTemporaryTables: 0,
    sample: 'secret',
  };
  const result = await run('inspect_expensive_queries', {}, Array(21).fill(row));
  assert.equal(result.items.length, 20);
  assert.equal(result.items[0].totalMs, 50);
  assert.equal(result.hasMore, true);
  assert.match(calls[0].sql, /SCHEMA_NAME = DATABASE\(\).*ORDER BY SUM_TIMER_WAIT DESC, DIGEST LIMIT 21/su);
  assert.doesNotMatch(calls[0].sql, /DIGEST_TEXT|SQL_TEXT|SAMPLE/iu);
  assert.deepEqual(await run('inspect_expensive_queries', {}, []), { items: [], hasMore: false });
});
