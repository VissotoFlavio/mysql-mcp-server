function fail() {
  return new Error('The structural DDL E2E scenario did not satisfy its expected sanitized contract.');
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
  if (!Array.isArray(events) || JSON.stringify(events).includes('structural-e2e-secret')) throw fail();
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

export async function runStructuralDdlScenarios(harness) {
  const admin = await harness.client(harness.fixtures.profiles.migrationAdmin);
  const schema = harness.fixtures.schemas.structural;
  const tables = harness.fixtures.tables;
  const operationIds = [];

  const schemaResult = operation(
    await admin.callTool('create_schema', {
      schema,
      charset: 'utf8mb4',
      collation: 'utf8mb4_0900_ai_ci',
      reason: 'Create isolated structural fixtures.',
    }),
    'create_schema',
  );
  operationIds.push(schemaResult.operationId);
  harness.deferSchemaCleanup(schema);

  const schemas = payload(await admin.callTool('list_accessible_schemas', {}));
  if (!includesMetadata(schemas, (entry) => entry.schemaName === schema)) throw fail();

  const base = operation(
    await admin.callTool(
      'create_table',
      tableInput(
        schema,
        tables.structuralBase,
        [integerColumn('record_id'), varcharColumn('label', 32, false), varcharColumn('unique_code', 32, false)],
        ['record_id'],
        'Create structural base fixture.',
      ),
    ),
    'create_table',
  );
  operationIds.push(base.operationId);

  const targetCheck = { schema, table: tables.structuralBase };
  const check = { ...targetCheck, constraint: 'mcp_e2e_record_min', reason: 'Verify integer bounds.' };
  const addCheck = 'alter_table_add_check_constraint';
  const dropCheck = 'alter_table_drop_check_constraint';
  operationIds.push(
    operation(await admin.callTool(addCheck, { ...check, predicate: { column: 'record_id', operator: 'gte', value: 0 } }), addCheck).operationId,
  );
  const checks = payload(await admin.callTool('inspect_check_constraints', targetCheck));
  if (checks.items?.length !== 1 || checks.items[0].name !== check.constraint || checks.items[0].enforced !== true) throw fail();
  operationIds.push(operation(await admin.callTool(dropCheck, check), dropCheck).operationId);
  if (payload(await admin.callTool('inspect_check_constraints', targetCheck)).items?.length !== 0) throw fail();

  const index = operation(
    await admin.callTool('create_index', {
      schema,
      table: tables.structuralBase,
      index: 'mcp_e2e_structural_label_idx',
      columns: ['label'],
      reason: 'Index structural labels.',
    }),
    'create_index',
  );
  operationIds.push(index.operationId);

  const uniqueIndex = operation(
    await admin.callTool('create_unique_index', {
      schema,
      table: tables.structuralBase,
      index: 'mcp_e2e_structural_code_uq',
      columns: ['unique_code'],
      reason: 'Keep structural codes unique.',
    }),
    'create_unique_index',
  );
  operationIds.push(uniqueIndex.operationId);

  const indexedRelations = payload(await admin.callTool('inspect_table_relations', { schema, table: tables.structuralBase }));
  if (
    !Array.isArray(indexedRelations.secondaryIndexes) ||
    !indexedRelations.secondaryIndexes.some(
      (index_) => record(index_) && index_.name === 'mcp_e2e_structural_label_idx' && index_.unique === false,
    ) ||
    !indexedRelations.secondaryIndexes.some((index_) => record(index_) && index_.name === 'mcp_e2e_structural_code_uq' && index_.unique === true)
  ) {
    throw fail();
  }

  const addedColumn = operation(
    await admin.callTool('alter_table_add_column', {
      schema,
      table: tables.structuralBase,
      column: varcharColumn('legacy_label', 32, true),
      reason: 'Add an optional structural label.',
    }),
    'alter_table_add_column',
  );
  operationIds.push(addedColumn.operationId);

  const modifiedColumn = operation(
    await admin.callTool('alter_table_modify_column', {
      schema,
      table: tables.structuralBase,
      column: 'legacy_label',
      definition: varcharColumn('legacy_label', 64, true),
      reason: 'Widen the structural label.',
    }),
    'alter_table_modify_column',
  );
  operationIds.push(modifiedColumn.operationId);

  const renamedColumn = operation(
    await admin.callTool('alter_table_rename_column', {
      schema,
      table: tables.structuralBase,
      column: 'legacy_label',
      newColumn: 'display_label',
      reason: 'Clarify the structural label.',
    }),
    'alter_table_rename_column',
  );
  operationIds.push(renamedColumn.operationId);

  const renamedDescription = payload(await admin.callTool('describe_table', { schema, table: tables.structuralBase }));
  if (!columnNames(renamedDescription).includes('display_label') || columnNames(renamedDescription).includes('legacy_label')) throw fail();

  const renamedTable = operation(
    await admin.callTool('rename_table', {
      schema,
      table: tables.structuralBase,
      newTable: tables.structuralFinal,
      reason: 'Finalize the structural fixture.',
    }),
    'rename_table',
  );
  operationIds.push(renamedTable.operationId);

  const view = operation(
    await admin.callTool('create_view', {
      schema,
      view: tables.structuralView,
      definition: { table: tables.structuralFinal, columns: ['record_id', 'label', 'display_label'] },
      reason: 'Expose structural fixture metadata.',
    }),
    'create_view',
  );
  operationIds.push(view.operationId);
  const views = payload(await admin.callTool('list_views', { schema }));
  if (!includesMetadata(views, (item) => item.viewName === tables.structuralView)) throw fail();
  const dependencies = payload(await admin.callTool('inspect_dependencies', { schema, table: tables.structuralView }));
  if (
    !includesMetadata(
      dependencies,
      (item) => item.relationKind === 'VIEW_REFERENCE' && item.directionName === 'OUTBOUND' && item.relatedName === tables.structuralFinal,
    )
  )
    throw fail();

  const parent = operation(
    await admin.callTool(
      'create_table',
      tableInput(schema, tables.structuralParent, [integerColumn('parent_id')], ['parent_id'], 'Create structural parent fixture.'),
    ),
    'create_table',
  );
  operationIds.push(parent.operationId);

  const child = operation(
    await admin.callTool(
      'create_table',
      tableInput(
        schema,
        tables.structuralChild,
        [integerColumn('child_id'), integerColumn('parent_id')],
        ['child_id'],
        'Create structural child fixture.',
      ),
    ),
    'create_table',
  );
  operationIds.push(child.operationId);

  const foreignKeyIndex = operation(
    await admin.callTool('create_index', {
      schema,
      table: tables.structuralChild,
      index: 'mcp_e2e_structural_parent_idx',
      columns: ['parent_id'],
      reason: 'Index structural parent references.',
    }),
    'create_index',
  );
  operationIds.push(foreignKeyIndex.operationId);

  const addedForeignKey = operation(
    await admin.callTool('alter_table_add_foreign_key', {
      schema,
      table: tables.structuralChild,
      constraint: 'mcp_e2e_structural_parent_fk',
      columns: ['parent_id'],
      referencedTable: tables.structuralParent,
      referencedColumns: ['parent_id'],
      onDelete: 'RESTRICT',
      onUpdate: 'RESTRICT',
      reason: 'Connect structural child to parent.',
    }),
    'alter_table_add_foreign_key',
  );
  operationIds.push(addedForeignKey.operationId);

  const foreignKeyRelations = payload(await admin.callTool('inspect_table_relations', { schema, table: tables.structuralChild }));
  if (
    !Array.isArray(foreignKeyRelations.foreignKeys) ||
    !foreignKeyRelations.foreignKeys.some((foreignKey) => record(foreignKey) && foreignKey.name === 'mcp_e2e_structural_parent_fk')
  ) {
    throw fail();
  }

  const removedForeignKey = operation(
    await admin.callTool('alter_table_drop_foreign_key', {
      schema,
      table: tables.structuralChild,
      constraint: 'mcp_e2e_structural_parent_fk',
      reason: 'Remove structural fixture relationship.',
    }),
    'alter_table_drop_foreign_key',
  );
  operationIds.push(removedForeignKey.operationId);

  const postDropRelations = payload(await admin.callTool('inspect_table_relations', { schema, table: tables.structuralChild }));
  if (
    !Array.isArray(postDropRelations.foreignKeys) ||
    postDropRelations.foreignKeys.some((foreignKey) => record(foreignKey) && foreignKey.name === 'mcp_e2e_structural_parent_fk')
  ) {
    throw fail();
  }

  const tablesAfterDdl = payload(await admin.callTool('list_accessible_tables', { schema }));
  for (const table of [tables.structuralFinal, tables.structuralParent, tables.structuralChild, tables.structuralView]) {
    if (!includesMetadata(tablesAfterDdl, (entry) => entry.tableName === table)) throw fail();
  }
  if (includesMetadata(tablesAfterDdl, (entry) => entry.tableName === tables.structuralBase)) throw fail();

  const viewDescription = payload(await admin.callTool('describe_table', { schema, table: tables.structuralView }));
  if (!record(viewDescription.table) || viewDescription.table.tableType !== 'VIEW' || columnNames(viewDescription).length !== 3) throw fail();

  expectSanitizedError(
    await admin.callTool('create_index', {
      schema,
      table: tables.structuralFinal,
      index: 'mcp_e2e_structural_label_idx',
      columns: ['label'],
      reason: 'structural-e2e-secret',
    }),
    'structural-e2e-secret',
  );

  assertDdlAudits(await admin.waitForAuditOperationEvents('ddl_attempt', operationIds), operationIds);
}
