import assert from 'node:assert/strict';
import test from 'node:test';

import { connect, createApplication, setup } from './read-only-client.js';

const target = { schema: 'catalog' };
const search = 'search_database_objects';
const graph = 'get_schema_graph';
const dependencies = 'inspect_dependencies';
const lists = {
  list_views: { viewName: 'summary', updatable: 'NO', checkOption: 'NONE' },
  list_triggers: { triggerName: 'changed', tableName: 'items', actionTiming: 'AFTER', actionEvent: 'UPDATE' },
  list_routines: { routineName: 'calculate', routineType: 'FUNCTION', dataAccess: 'READS SQL DATA', isDeterministic: 'YES' },
  list_events: { eventName: 'daily', eventType: 'RECURRING', eventStatus: 'REPLICA_SIDE_DISABLED' },
};
const column = { objectKind: 'COLUMN', objectName: 'item_id', tableName: 'items' };
const isolated = (sourceTable: string) => ({
  sourceTable,
  targetTable: null,
  constraintName: null,
  sourceColumn: null,
  targetColumn: null,
  ordinalPosition: null,
});
const fk = (sourceTable: string, targetTable: string, ordinalPosition = 1) => ({
  sourceTable,
  targetTable,
  constraintName: sourceTable + '_' + targetTable,
  sourceColumn: 'ref' + ordinalPosition,
  targetColumn: 'id' + ordinalPosition,
  ordinalPosition,
});

test('advertises all discovery contracts as read-only and projects only structural fields', async (t) => {
  const { client, calls, run } = await setup(t);
  const response = await client.request('tools/list', {});
  const tools = response.result?.tools as { name: string; annotations: { readOnlyHint: boolean }; outputSchema: unknown }[];
  for (const name of [search, dependencies, graph, ...Object.keys(lists)]) {
    const tool = tools.find((entry) => entry.name === name);
    assert(tool?.annotations.readOnlyHint && tool.outputSchema);
  }
  for (const [name, entry] of Object.entries(lists)) {
    const data = await run(name, target, [{ ...entry, definition: 'secret', definer: 'secret' }]);
    assert.deepEqual(data, { metadata: [entry], nextCursor: null });
    const call = calls.at(-1)!;
    assert.deepEqual(call.values, ['catalog', 0]);
    assert.equal(call.timeout, 30000);
    assert.match(call.sql, /LIMIT 51 OFFSET \?$/u);
    assert.doesNotMatch(call.sql, /DEFINER|DEFINITION|ACTION_STATEMENT|SELECT \*/iu);
  }
});

test('search binds literal fragments and restricts the catalog by kind', async (t) => {
  const { run, calls } = await setup(t);
  const args = { ...target, term: "%_'?" };
  assert.deepEqual((await run(search, args, [column])).metadata, [column]);
  assert.deepEqual(calls[0].values, Array(7).fill(['catalog', args.term]).flat().concat(0));
  assert(!calls[0].sql.includes(args.term));
  assert.match(calls[0].sql, /LOCATE/u);
  await run(search, { ...args, kind: 'COLUMN' }, [column]);
  assert.deepEqual(calls[1].values, ['catalog', args.term, 0]);
  assert.doesNotMatch(calls[1].sql, /UNION/u);
});

test('page cursors are single-use and bound to the server, operation, schema and filters', async (t) => {
  const { run, request, calls } = await setup(t);
  const other = await setup(t);
  const args = { ...target, term: 'id' };
  const page = await run(search, args, Array(51).fill(column));
  assert.equal(page.metadata.length, 50);
  assert.match(page.nextCursor, /^[a-f0-9]{64}$/u);
  const next = { ...args, cursor: page.nextCursor };
  for (const changed of [{ term: 'x' }, { schema: 'other' }, { kind: 'COLUMN' }]) {
    assert.equal((await request(search, { ...next, ...changed })).result?.isError, true);
  }
  assert.equal((await request('list_views', { ...target, cursor: next.cursor })).result?.isError, true);
  assert.equal((await other.request(search, next)).result?.isError, true);
  assert.equal(other.calls.length, 0);
  assert.equal(calls.length, 1);
  assert.deepEqual(await run(search, next, [column]), { metadata: [column], nextCursor: null });
  assert.equal((calls[1].values as number[]).at(-1), 50);
  assert.equal((await request(search, next)).result?.isError, true);
  assert.equal(calls.length, 2);
});

test('queries direct FK, view and trigger dependencies with a bound target', async (t) => {
  const { run, calls } = await setup(t);
  const data = [
    { relationKind: 'FOREIGN_KEY', directionName: 'OUTBOUND', relatedSchema: 'catalog', relatedName: 'parents', constraintName: 'item_parent' },
    { relationKind: 'VIEW_REFERENCE', directionName: 'INBOUND', relatedSchema: 'catalog', relatedName: 'summary', constraintName: null },
    { relationKind: 'TRIGGER', directionName: 'INBOUND', relatedSchema: 'catalog', relatedName: 'changed', constraintName: null },
  ];
  assert.deepEqual((await run(dependencies, { ...target, table: 'items' }, data)).metadata, data);
  assert.deepEqual(calls[0].values, [...Array(5).fill(['catalog', 'items']).flat(), 0]);
  assert.match(calls[0].sql, /VIEW_TABLE_USAGE/u);
  assert.doesNotMatch(calls[0].sql, /DEFINER|DEFINITION|ACTION_STATEMENT/iu);
});

test('graph keeps isolated tables and composite keys, handles cycles and hides unavailable endpoints', async (t) => {
  const { run, calls } = await setup(t);
  const rows = [fk('a', 'b'), fk('a', 'b', 2), fk('b', 'a'), fk('c', 'b'), fk('d', 'secret'), isolated('e')];
  const whole = await run(graph, target, rows);
  assert.deepEqual(whole.nodes, ['a', 'b', 'c', 'd', 'e']);
  assert.equal(whole.edges.length, 3);
  assert.deepEqual(whole.edges[0].columns, [
    { source: 'ref1', target: 'id1' },
    { source: 'ref2', target: 'id2' },
  ]);
  assert.equal(whole.truncated, false);
  assert.deepEqual(calls[0].values, ['catalog']);
  assert.match(calls[0].sql, /LIMIT 2049$/u);
  const root = { ...target, rootTable: 'a' };
  assert.deepEqual((await run(graph, root, rows)).nodes, ['a', 'b']);
  assert.deepEqual((await run(graph, { ...root, depth: 2 }, rows)).nodes, ['a', 'b', 'c']);
  assert.deepEqual((await run(graph, { ...root, depth: 0 }, rows)).nodes, ['a']);
  assert.equal((await run(graph, { ...root, depth: 5 }, rows)).edges.length, 3);
});

test('graph bounds nodes and edges and rejects partial keys or oversized input', async (t) => {
  const { request, run } = await setup(t);
  const nodes = await run(
    graph,
    target,
    Array.from({ length: 101 }, (_, i) => isolated('node' + i)),
  );
  assert.equal(nodes.nodes.length, 100);
  assert(nodes.truncated);
  const composite = Array.from({ length: 17 }, (_, i) => Array.from({ length: 16 }, (_, j) => fk('node' + i, 'node0', j + 1))).flat();
  const result = await run(graph, target, composite);
  assert.equal(result.edges.length, 16);
  assert(result.truncated);
  for (const rows of [[fk('a', 'b', 2)], Array(2049).fill(isolated('node'))]) {
    assert.equal((await request(graph, target, rows)).result?.isError, true);
  }
  assert.equal((await request(graph, { ...target, rootTable: 'missing' }, [])).result?.isError, true);
});

test('rejects invalid arguments before reading and malformed catalog values before output', async (t) => {
  const { request, calls } = await setup(t);
  for (const [name, extra] of [
    [search, { term: ' ' }],
    [search, { term: 'x', kind: 'OTHER' }],
    [dependencies, { table: 'a'.repeat(65) }],
    [graph, { depth: 1 }],
    [graph, { depth: 6, rootTable: 'a' }],
    ['list_views', { sql: 'SELECT 1' }],
    ['list_events', { cursor: 'invalid' }],
  ] as const) {
    const response = await request(name, { ...target, ...extra });
    assert(!response.result || response.result.isError);
  }
  assert.equal(calls.length, 0);
  for (const rows of [[{ ...lists.list_events, eventStatus: 'secret' }], Array(52).fill(lists.list_events)]) {
    assert.equal((await request('list_events', target, rows)).result?.isError, true);
  }
});

test('sanitizes catalog read failures without retrying', async (t) => {
  let calls = 0;
  const client = await connect(
    createApplication(async () => {
      calls++;
      throw Object.assign(new Error('secret'), { code: 'ER_TABLEACCESS_DENIED_ERROR' });
    }),
  );
  t.after(() => client.close());
  const response = await client.request('tools/call', { name: 'list_routines', arguments: target });
  assert.equal(response.result?.isError, true);
  assert.equal((response.result?.structuredContent as { code: string }).code, 'MYSQL_QUERY_AUTHORIZATION_DENIED');
  assert.doesNotMatch(JSON.stringify(response), /secret/u);
  assert.equal(calls, 1);
});
