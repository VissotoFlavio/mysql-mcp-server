import { runE2ePhase } from './run.mjs';

function scenarioFailure() {
  return new Error('The read-only E2E scenario did not satisfy its expected sanitized contract.');
}

function readOnlyStep(label, run) {
  return runE2ePhase(`read-only ${label}`, run);
}

function record(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toolText(response) {
  if (!record(response) || !Array.isArray(response.content) || response.content.length !== 1) throw scenarioFailure();
  const [content] = response.content;
  if (!record(content) || content.type !== 'text' || typeof content.text !== 'string') throw scenarioFailure();
  return content.text;
}

function successPayload(response) {
  if (response.isError === true) throw scenarioFailure();
  try {
    const payload = JSON.parse(toolText(response));
    if (!record(payload)) throw scenarioFailure();
    return payload;
  } catch {
    throw scenarioFailure();
  }
}

function matchingMetadata(payload, predicate) {
  return Array.isArray(payload.metadata) && payload.metadata.some((entry) => record(entry) && predicate(entry));
}

function isProbeValue(value) {
  return value === 1 || value === '1';
}

function expectSanitizedError(response, expected, code, forbidden) {
  const text = toolText(response);
  if (
    response.isError !== true ||
    text !== expected ||
    text.includes(forbidden) ||
    !record(response.structuredContent) ||
    response.structuredContent.code !== code ||
    response.structuredContent.message !== expected
  )
    throw scenarioFailure();
}

export async function runReadOnlyScenarios(harness) {
  const reader = await readOnlyStep('fixture setup', async () => {
    await harness.prepareReadOnlyFixtures();
    await harness.assertTableExists(harness.fixtures.tables.records);
    await harness.assertTableExists(harness.fixtures.tables.relations);
    return harness.client(harness.fixtures.profiles.reader);
  });

  await readOnlyStep('metadata discovery', async () => {
    const schemas = successPayload(await reader.callTool('list_accessible_schemas', {}));
    if (!matchingMetadata(schemas, (entry) => entry.schemaName === harness.fixtures.database)) throw scenarioFailure();

    const tables = successPayload(await reader.callTool('list_accessible_tables', { schema: harness.fixtures.database }));
    if (
      !matchingMetadata(tables, (entry) => entry.tableName === harness.fixtures.tables.records) ||
      !matchingMetadata(tables, (entry) => entry.tableName === harness.fixtures.tables.relations)
    ) {
      throw scenarioFailure();
    }
  });

  await readOnlyStep('advanced discovery', async () => {
    const schema = harness.fixtures.database;
    const { records, relations } = harness.fixtures.tables;
    const search = successPayload(await reader.callTool('search_database_objects', { schema, term: 'record_id' }));
    if (!matchingMetadata(search, (item) => item.objectKind === 'COLUMN' && item.tableName === records && item.objectName === 'record_id'))
      throw scenarioFailure();
    const graph = successPayload(await reader.callTool('get_schema_graph', { schema, rootTable: records, depth: 1 }));
    if (!graph.edges.some((edge) => edge.source === relations && edge.target === records && edge.columns[0].source === 'record_id'))
      throw scenarioFailure();
    const dependencies = successPayload(await reader.callTool('inspect_dependencies', { schema, table: records }));
    if (!matchingMetadata(dependencies, (item) => item.directionName === 'INBOUND' && item.relatedName === relations)) throw scenarioFailure();
    const admin = await harness.client(harness.fixtures.profiles.migrationAdmin);
    for (const name of ['list_routines', 'list_events']) {
      const result = successPayload(await admin.callTool(name, { schema }));
      if (!Array.isArray(result.metadata) || result.metadata.length > 50) throw scenarioFailure();
    }
  });

  await readOnlyStep('diagnostic snapshots', async () => {
    const stats = successPayload(
      await reader.callTool('inspect_table_stats', {
        schema: harness.fixtures.database,
        table: harness.fixtures.tables.records,
      }),
    );
    if (!Object.hasOwn(stats, 'estimatedRows') || !Object.hasOwn(stats, 'dataBytes')) throw scenarioFailure();
    const grants = successPayload(await reader.callTool('inspect_permissions', {}));
    if (!grants.items.some((item) => item.scope === 'schema' && item.privilege === 'SELECT')) throw scenarioFailure();

    const admin = await harness.client(harness.fixtures.profiles.migrationAdmin);
    const status = successPayload(await admin.callTool('inspect_database_health', {}));
    if (!(status.maxConnections > 0) || !Array.isArray(status.alerts)) throw scenarioFailure();
    for (const name of ['inspect_locks', 'inspect_active_queries']) {
      const snapshot = successPayload(await admin.callTool(name, {}));
      if (!Array.isArray(snapshot.items) || snapshot.items.length > 50 || typeof snapshot.hasMore !== 'boolean') throw scenarioFailure();
    }
  });

  await readOnlyStep('table description', async () => {
    const description = successPayload(
      await reader.callTool('describe_table', {
        schema: harness.fixtures.database,
        table: harness.fixtures.tables.records,
      }),
    );
    if (
      !record(description.table) ||
      description.table.tableName !== harness.fixtures.tables.records ||
      !Array.isArray(description.columns) ||
      description.columns.length !== 2
    ) {
      throw scenarioFailure();
    }
  });

  await readOnlyStep('relation inspection', async () => {
    const relations = successPayload(
      await reader.callTool('inspect_table_relations', {
        schema: harness.fixtures.database,
        table: harness.fixtures.tables.records,
      }),
    );
    if (!Array.isArray(relations.foreignKeys) || relations.foreignKeys.length !== 1) throw scenarioFailure();
  });

  await readOnlyStep('bounded query', async () => {
    const query = successPayload(
      await reader.callTool('execute_read_only_query', {
        sql: `SELECT record_id FROM \`${harness.fixtures.tables.records}\` WHERE record_id = ? LIMIT 1`,
        parameters: [1],
      }),
    );
    if (!Array.isArray(query.columns) || query.columns.length !== 1 || !Array.isArray(query.rows) || query.rows.length !== 1) throw scenarioFailure();
  });

  await readOnlyStep('constant query', async () => {
    const probe = successPayload(
      await reader.callTool('execute_read_only_query', {
        sql: 'SELECT 1 AS probe',
        parameters: [],
      }),
    );
    if (!Array.isArray(probe.rows) || probe.rows.length !== 1 || !isProbeValue(probe.rows[0]?.probe)) throw scenarioFailure();
  });

  await readOnlyStep('bounded explain', async () => {
    const plan = successPayload(
      await reader.callTool('explain_read_only_query', {
        sql: `SELECT record_id FROM \`${harness.fixtures.tables.records}\` WHERE record_id = ? LIMIT 1`,
        parameters: [1],
      }),
    );
    if (!Array.isArray(plan.columns) || !Array.isArray(plan.rows) || plan.rows.length === 0) throw scenarioFailure();
  });

  await readOnlyStep('performance analysis', async () => {
    const target = { schema: harness.fixtures.database, table: harness.fixtures.tables.records };
    const plan = successPayload(
      await reader.callTool('analyze_query_performance', {
        sql: `SELECT record_id FROM \`${target.table}\` WHERE record_id = ? LIMIT 1`,
        parameters: [1],
      }),
    );
    if (!Array.isArray(plan.steps) || !plan.steps.length || !Array.isArray(plan.recommendations)) throw scenarioFailure();
    const indexes = successPayload(await reader.callTool('analyze_table_indexes', target));
    if (!indexes.hasPrimaryKey || indexes.indexCount !== 1) throw scenarioFailure();
    const covered = successPayload(await reader.callTool('recommend_table_indexes', { ...target, columns: ['record_id'] }));
    const candidate = successPayload(await reader.callTool('recommend_table_indexes', { ...target, columns: ['label'] }));
    if (covered.action !== 'COVERED' || candidate.action !== 'CONSIDER_BTREE') throw scenarioFailure();
    const admin = await harness.client(harness.fixtures.profiles.migrationAdmin);
    const digests = successPayload(await admin.callTool('inspect_expensive_queries', {}));
    if (!Array.isArray(digests.items) || digests.items.length > 20 || typeof digests.hasMore !== 'boolean') throw scenarioFailure();
  });

  await readOnlyStep('write rejection', async () => {
    expectSanitizedError(
      await reader.callTool('execute_read_only_query', {
        sql: `DELETE FROM \`${harness.fixtures.tables.records}\``,
        parameters: [],
      }),
      'The query must be a single approved read-only SELECT statement.',
      'MYSQL_QUERY_POLICY_REJECTED',
      harness.fixtures.tables.records,
    );
    expectSanitizedError(
      await reader.callTool('explain_read_only_query', {
        sql: `DELETE FROM \`${harness.fixtures.tables.records}\``,
        parameters: [],
      }),
      'The query must be a single approved read-only SELECT statement.',
      'MYSQL_QUERY_POLICY_REJECTED',
      harness.fixtures.tables.records,
    );
  });

  await readOnlyStep('execution failure', async () => {
    const missingTable = 'mcp_e2e_unavailable';
    expectSanitizedError(
      await reader.callTool('execute_read_only_query', {
        sql: `SELECT record_id FROM \`${missingTable}\` LIMIT 1`,
        parameters: [],
      }),
      'MySQL could not execute the read-only query. Verify its supported syntax and accessible metadata.',
      'MYSQL_QUERY_EXECUTION_FAILED',
      missingTable,
    );
    expectSanitizedError(
      await reader.callTool('explain_read_only_query', {
        sql: `SELECT record_id FROM \`${missingTable}\` LIMIT 1`,
        parameters: [],
      }),
      'MySQL could not execute the read-only query. Verify its supported syntax and accessible metadata.',
      'MYSQL_QUERY_EXECUTION_FAILED',
      missingTable,
    );
  });
}
