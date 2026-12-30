function fail() {
  return new Error('The DML E2E scenario did not satisfy its expected sanitized contract.');
}

function record(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function payload(response) {
  if (!record(response) || response.isError === true || !Array.isArray(response.content) || response.content.length !== 1) throw fail();
  try {
    const value = JSON.parse(response.content[0].text);
    if (!record(value)) throw fail();
    return value;
  } catch {
    throw fail();
  }
}

function rejected(response) {
  if (!record(response) || response.isError !== true || !Array.isArray(response.content) || response.content.length !== 1) throw fail();
  if (typeof response.content[0].text !== 'string' || /dml-e2e-secret|mcp_e2e_mutations/u.test(response.content[0].text)) throw fail();
}

function auditedOperations(events, operationIds) {
  if (!Array.isArray(events) || events.length !== operationIds.length * 2 || JSON.stringify(events).includes('dml-e2e-secret')) throw fail();

  for (const operationId of operationIds) {
    const entries = events.filter((event) => record(event) && event.operationId === operationId);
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

async function rowCount(reader, table, id) {
  const value = payload(
    await reader.callTool('execute_read_only_query', {
      sql: `SELECT record_id FROM \`${table}\` WHERE record_id = ? LIMIT 1`,
      parameters: [id],
    }),
  );
  if (!Array.isArray(value.rows)) throw fail();
  return value.rows.length;
}

export async function runDmlScenarios(harness) {
  await harness.prepareDmlFixture();
  await harness.assertTableExists(harness.fixtures.tables.dml);
  const writer = await harness.client(harness.fixtures.profiles.writer);
  const reader = await harness.client(harness.fixtures.profiles.reader);
  const target = { schema: harness.fixtures.database, table: harness.fixtures.tables.dml };

  const inserted = payload(
    await writer.callTool('insert_rows', { ...target, rows: [{ record_id: 1, label: 'dml-e2e-secret' }], reason: 'controlled insert' }),
  );
  if (inserted.operation !== 'insert' || inserted.affectedRows !== 1 || typeof inserted.operationId !== 'string') throw fail();
  if ((await rowCount(reader, target.table, 1)) !== 1) throw fail();

  for (const tool of ['get_approval_status', 'revoke_approval']) {
    const status = payload(await writer.callTool(tool, {}));
    if (!Array.isArray(status.rememberedScopes) || status.rememberedScopes.length) throw fail();
  }
  const upserted = payload(
    await writer.callTool('upsert_rows', {
      ...target,
      rows: [{ record_id: 1, label: 'replacement' }],
      updateColumns: ['label'],
      reason: 'controlled upsert',
    }),
  );
  if (upserted.operation !== 'upsert' || upserted.affectedRows !== 2 || typeof upserted.operationId !== 'string') throw fail();

  const updateInput = {
    ...target,
    values: { label: 'updated' },
    filters: [{ column: 'record_id', operator: 'eq', value: 1 }],
    limit: 1,
    reason: 'controlled update',
  };
  const previewUpdate = payload(await writer.callTool('preview_update_rows', updateInput));
  if (
    previewUpdate.operation !== 'update' ||
    previewUpdate.matchedRows !== 1 ||
    previewUpdate.countIsExact !== true ||
    previewUpdate.hasMoreMatches !== false
  )
    throw fail();
  const updated = payload(await writer.callTool('update_rows', updateInput));
  if (updated.operation !== 'update' || updated.matchedRows !== 1 || updated.affectedRows !== 1 || typeof updated.operationId !== 'string')
    throw fail();

  const noMatch = payload(
    await writer.callTool('update_rows', {
      ...target,
      values: { label: 'unchanged' },
      filters: [{ column: 'record_id', operator: 'eq', value: 99 }],
      limit: 1,
      reason: 'zero match',
    }),
  );
  if (noMatch.matchedRows !== 0 || noMatch.affectedRows !== 0 || typeof noMatch.operationId !== 'string') throw fail();

  const deleteInput = { ...target, filters: [{ column: 'record_id', operator: 'eq', value: 1 }], limit: 1, reason: 'controlled delete' };
  const previewDelete = payload(await writer.callTool('preview_delete_rows', deleteInput));
  if (previewDelete.operation !== 'delete' || previewDelete.matchedRows !== 1) throw fail();
  const deleted = payload(await writer.callTool('delete_rows', deleteInput));
  if (deleted.operation !== 'delete' || deleted.affectedRows !== 1 || typeof deleted.operationId !== 'string') throw fail();
  if ((await rowCount(reader, target.table, 1)) !== 0) throw fail();

  const table = target.table;
  const added = payload(await writer.callTool('execute_sql', { sql: 'INSERT INTO ' + table + " (record_id, label) VALUES (2, 'sample')" }));
  if (added.affectedRows !== 1) throw fail();
  const changed = payload(await writer.callTool('execute_sql', { sql: 'UPDATE ' + table + " SET label = 'a;b'" }));
  if (changed.affectedRows !== 1) throw fail();
  rejected(await writer.callTool('execute_sql', { sql: 'DELETE FROM ' + table + '; SELECT 1' }));
  if ((await rowCount(reader, table, 2)) !== 1) throw fail();
  const removed = payload(await writer.callTool('execute_sql', { sql: 'DELETE FROM ' + table }));
  if (removed.affectedRows !== 1 || (await rowCount(reader, table, 2)) !== 0) throw fail();

  rejected(await writer.callTool('update_rows', { ...target, values: {}, filters: [], limit: 1, reason: 'controlled reject' }));
  auditedOperations(await writer.waitForAuditEvents('dml_attempt', 10), [
    inserted.operationId,
    upserted.operationId,
    updated.operationId,
    noMatch.operationId,
    deleted.operationId,
  ]);
}
