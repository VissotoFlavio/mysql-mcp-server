import { runE2eSuite } from './run.mjs';

const cleanupFailureMessage = 'The E2E MCP stdio harness could not safely clean up its disposable resources.';
const cleanupSecret = 'cleanup-e2e-secret';

function fail() {
  return new Error('The destructive DDL E2E scenario did not satisfy its expected sanitized contract.');
}

function record(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toolText(response) {
  if (!record(response) || !Array.isArray(response.content) || response.content.length !== 1) throw fail();
  const [content] = response.content;
  if (!record(content) || content.type !== 'text' || typeof content.text !== 'string') throw fail();
  return content.text;
}

function payload(response) {
  if (response.isError === true) throw fail();
  try {
    const value = JSON.parse(toolText(response));
    if (!record(value)) throw fail();
    return value;
  } catch {
    throw fail();
  }
}

function operation(response, expected) {
  const value = payload(response);
  if (value.operation !== expected || typeof value.operationId !== 'string' || value.operationId.length === 0) throw fail();
  return value;
}

function expectSanitizedError(response, forbidden) {
  const text = toolText(response);
  if (response.isError !== true || text.includes(forbidden)) throw fail();
}

function includesMetadata(value, predicate) {
  return Array.isArray(value.metadata) && value.metadata.some((entry) => record(entry) && predicate(entry));
}

function columnNames(description) {
  if (!Array.isArray(description.columns)) throw fail();
  return description.columns.map((column) => {
    if (!record(column) || typeof column.columnName !== 'string') throw fail();
    return column.columnName;
  });
}

function assertDdlAudits(events, operationIds) {
  if (!Array.isArray(events) || JSON.stringify(events).includes('destructive-e2e-secret')) throw fail();
  const successfulEvents = events.filter((event) => record(event) && operationIds.includes(event.operationId));
  if (successfulEvents.length !== operationIds.length * 2) throw fail();

  for (const operationId of operationIds) {
    const entries = successfulEvents.filter((event) => record(event) && event.operationId === operationId);
    if (
      entries.length !== 2 ||
      entries[0].phase !== 'started' ||
      entries[0].result !== null ||
      entries[1].phase !== 'completed' ||
      entries[1].result !== 'succeeded' ||
      entries[1].retryAdvice !== null
    ) {
      throw fail();
    }
  }
}

function tableInput(schema, table, columns, primaryKey, reason) {
  return { schema, table, columns, primaryKey, reason };
}

const integerColumn = (name) => ({ name, type: { kind: 'integer', integerType: 'int' }, nullable: false });
const varcharColumn = (name, length, nullable) => ({ name, type: { kind: 'varchar', length }, nullable });

export async function runDestructiveCleanupFailureScenario(runtime) {
  try {
    await runE2eSuite(runtime, async (harness) => {
      const admin = await harness.client(harness.fixtures.profiles.migrationAdmin);
      const schema = harness.fixtures.schemas.destructive;
      operation(
        await admin.callTool('create_schema', {
          schema,
          charset: 'utf8mb4',
          collation: 'utf8mb4_0900_ai_ci',
          reason: 'Create cleanup resilience fixture.',
        }),
        'create_schema',
      );
      harness.deferSchemaCleanup(schema);
      harness.deferCleanup(async () => {
        throw new Error(cleanupSecret);
      });
    });
    throw fail();
  } catch (error) {
    if (!(error instanceof Error) || error.message !== cleanupFailureMessage || error.message.includes(cleanupSecret)) throw fail();
  }
}

export async function runDestructiveDdlScenarios(harness) {
  const admin = await harness.client(harness.fixtures.profiles.migrationAdmin);
  const schema = harness.fixtures.schemas.destructive;
  const tables = harness.fixtures.tables;
  const operationIds = [];

  if (schema === harness.fixtures.database) throw fail();
  const createdSchema = operation(
    await admin.callTool('create_schema', {
      schema,
      charset: 'utf8mb4',
      collation: 'utf8mb4_0900_ai_ci',
      reason: 'Create isolated destructive fixtures.',
    }),
    'create_schema',
  );
  operationIds.push(createdSchema.operationId);
  harness.deferSchemaCleanup(schema);

  const truncateFixture = operation(
    await admin.callTool(
      'create_table',
      tableInput(
        schema,
        tables.destructiveTruncate,
        [integerColumn('record_id'), varcharColumn('label', 32, false)],
        ['record_id'],
        'Create truncate fixture.',
      ),
    ),
    'create_table',
  );
  operationIds.push(truncateFixture.operationId);
  payload(
    await admin.callTool('insert_rows', {
      schema,
      table: tables.destructiveTruncate,
      rows: [{ record_id: 1, label: 'truncate-e2e-value' }],
      reason: 'Seed truncate fixture.',
    }),
  );
  const truncated = operation(
    await admin.callTool('truncate_table', { schema, table: tables.destructiveTruncate, reason: 'Clear truncate fixture.' }),
    'truncate_table',
  );
  operationIds.push(truncated.operationId);
  const truncateRows = payload(
    await admin.callTool('execute_read_only_query', {
      sql: `SELECT record_id FROM \`${schema}\`.\`${tables.destructiveTruncate}\` LIMIT 1`,
      parameters: [],
    }),
  );
  if (!Array.isArray(truncateRows.rows) || truncateRows.rows.length !== 0) throw fail();

  const indexedFixture = operation(
    await admin.callTool(
      'create_table',
      tableInput(
        schema,
        tables.destructiveIndex,
        [integerColumn('record_id'), varcharColumn('label', 32, false)],
        ['record_id'],
        'Create index fixture.',
      ),
    ),
    'create_table',
  );
  operationIds.push(indexedFixture.operationId);
  const createdIndex = operation(
    await admin.callTool('create_index', {
      schema,
      table: tables.destructiveIndex,
      index: 'mcp_e2e_destructive_label_idx',
      columns: ['label'],
      reason: 'Create removable fixture index.',
    }),
    'create_index',
  );
  operationIds.push(createdIndex.operationId);
  const droppedIndex = operation(
    await admin.callTool('drop_index', {
      schema,
      table: tables.destructiveIndex,
      index: 'mcp_e2e_destructive_label_idx',
      reason: 'Remove fixture index.',
    }),
    'drop_index',
  );
  operationIds.push(droppedIndex.operationId);
  const indexRelations = payload(await admin.callTool('inspect_table_relations', { schema, table: tables.destructiveIndex }));
  if (
    !Array.isArray(indexRelations.secondaryIndexes) ||
    indexRelations.secondaryIndexes.some((index_) => record(index_) && index_.name === 'mcp_e2e_destructive_label_idx')
  ) {
    throw fail();
  }

  const viewSource = operation(
    await admin.callTool(
      'create_table',
      tableInput(
        schema,
        tables.destructiveViewSource,
        [integerColumn('record_id'), varcharColumn('label', 32, false)],
        ['record_id'],
        'Create view source fixture.',
      ),
    ),
    'create_table',
  );
  operationIds.push(viewSource.operationId);
  const createdView = operation(
    await admin.callTool('create_view', {
      schema,
      view: tables.destructiveView,
      definition: { table: tables.destructiveViewSource, columns: ['record_id', 'label'] },
      reason: 'Create removable fixture view.',
    }),
    'create_view',
  );
  operationIds.push(createdView.operationId);
  const droppedView = operation(
    await admin.callTool('drop_view', { schema, view: tables.destructiveView, reason: 'Remove fixture view.' }),
    'drop_view',
  );
  operationIds.push(droppedView.operationId);

  const tableFixture = operation(
    await admin.callTool(
      'create_table',
      tableInput(schema, tables.destructiveTable, [integerColumn('record_id')], ['record_id'], 'Create drop-table fixture.'),
    ),
    'create_table',
  );
  operationIds.push(tableFixture.operationId);
  const droppedTable = operation(
    await admin.callTool('drop_table', { schema, table: tables.destructiveTable, reason: 'Remove fixture table.' }),
    'drop_table',
  );
  operationIds.push(droppedTable.operationId);

  const columnFixture = operation(
    await admin.callTool(
      'create_table',
      tableInput(
        schema,
        tables.destructiveColumn,
        [integerColumn('record_id'), varcharColumn('obsolete_label', 32, true)],
        ['record_id'],
        'Create drop-column fixture.',
      ),
    ),
    'create_table',
  );
  operationIds.push(columnFixture.operationId);
  const droppedColumn = operation(
    await admin.callTool('alter_table_drop_column', {
      schema,
      table: tables.destructiveColumn,
      column: 'obsolete_label',
      reason: 'Remove obsolete fixture column.',
    }),
    'alter_table_drop_column',
  );
  operationIds.push(droppedColumn.operationId);
  const columnDescription = payload(await admin.callTool('describe_table', { schema, table: tables.destructiveColumn }));
  if (columnNames(columnDescription).includes('obsolete_label')) throw fail();

  const remainingTables = payload(await admin.callTool('list_accessible_tables', { schema }));
  for (const table of [tables.destructiveView, tables.destructiveTable]) {
    if (includesMetadata(remainingTables, (entry) => entry.tableName === table)) throw fail();
  }

  const droppedSchema = operation(await admin.callTool('drop_schema', { schema, reason: 'Remove isolated destructive fixtures.' }), 'drop_schema');
  operationIds.push(droppedSchema.operationId);
  const schemas = payload(await admin.callTool('list_accessible_schemas', {}));
  if (includesMetadata(schemas, (entry) => entry.schemaName === schema)) throw fail();

  expectSanitizedError(await admin.callTool('drop_schema', { schema, reason: 'destructive-e2e-secret' }), 'destructive-e2e-secret');
  assertDdlAudits(await admin.waitForAuditOperationEvents('ddl_attempt', operationIds), operationIds);
}
