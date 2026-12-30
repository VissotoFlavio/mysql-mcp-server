import { runE2ePhase } from './run.mjs';

function fail() {
  return new Error('The migration-administration E2E scenario did not satisfy its expected sanitized contract.');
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

function confirmation(operationName, target) {
  return `confirm:${operationName}:${JSON.stringify(target)}`;
}

function assertSafeError(response, code, forbidden, retryAdvice) {
  if (
    response.isError !== true ||
    response.structuredContent?.code !== code ||
    response.structuredContent?.retryAdvice !== retryAdvice ||
    JSON.stringify(response).includes(forbidden)
  ) {
    throw fail();
  }
}

function tableInput(schema, table, columns, primaryKey, reason) {
  return { schema, table, columns, primaryKey, reason };
}

const integerColumn = (name) => ({ name, type: { kind: 'integer', integerType: 'int' }, nullable: false });
const varcharColumn = (name) => ({ name, type: { kind: 'varchar', length: 32 }, nullable: false });

function triggerTarget(schema, source, destination, trigger, timing, event, row) {
  return {
    kind: 'trigger',
    schema,
    table: source,
    trigger,
    timing,
    event,
    destinationSchema: schema,
    destinationTable: destination,
    mappings: `record_id:${row}:record_id,status:${row}:status`,
  };
}

function assertMigrationAudits(events, operationIds, forbidden) {
  if (!Array.isArray(events) || JSON.stringify(events).includes(forbidden)) throw fail();
  if (events.length !== operationIds.length * 2) throw fail();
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

export async function runMigrationAdministrationScenarios(harness) {
  const admin = await harness.client(harness.fixtures.profiles.migrationAdmin);
  const schema = harness.fixtures.schemas.migration;
  const user = harness.fixtures.users.migrationExecutor;
  const host = '%';
  const migrationOperationIds = [];

  harness.deferSchemaCleanup(schema);
  operation(
    await admin.callTool('create_schema', {
      schema,
      charset: 'utf8mb4',
      collation: 'utf8mb4_0900_ai_ci',
      reason: 'Create isolated migration-administration fixtures.',
    }),
    'create_schema',
  );
  const principalTarget = { kind: 'principal', principal: `${user}@${host}` };
  assertSafeError(
    await admin.callTool('create_migration_principal', {
      user,
      host,
      credentialReference: 'migration_executor',
      confirmation: 'migration-e2e-secret',
    }),
    'MYSQL_MIGRATION_ADMIN_INVALID_ARGUMENT',
    'migration-e2e-secret',
  );
  const principalInput = {
    user,
    host,
    credentialReference: 'migration_executor',
    confirmation: confirmation('create_migration_principal', principalTarget),
  };
  harness.deferMigrationExecutorCleanup();
  await runE2ePhase('migration permission denial', async () => {
    const limited = await harness.client(harness.fixtures.profiles.migrationLimited);
    assertSafeError(await limited.callTool('create_migration_principal', principalInput), 'MYSQL_MIGRATION_ADMIN_PERMISSION_DENIED', user);
  });
  const principal = await runE2ePhase('create migration principal', async () =>
    operation(await admin.callTool('create_migration_principal', principalInput), 'create_migration_principal'),
  );
  migrationOperationIds.push(principal.operationId);

  const initialBinaryLogTrust = await runE2ePhase('inspect binary-log prerequisite', async () =>
    payload(await admin.callTool('inspect_binary_log_trust', {})),
  );
  if (typeof initialBinaryLogTrust.binaryLoggingEnabled !== 'boolean' || typeof initialBinaryLogTrust.trustFunctionCreatorsEnabled !== 'boolean')
    throw fail();
  const initialTrustEnabled = initialBinaryLogTrust.trustFunctionCreatorsEnabled;
  const transitionedTrustEnabled = !initialTrustEnabled;
  const enableBinaryLogTrustTarget = {
    kind: 'binary_log_trust',
    expected: initialTrustEnabled ? '1' : '0',
    enabled: transitionedTrustEnabled ? '1' : '0',
  };
  const transitionedBinaryLogTrust = await runE2ePhase('set binary-log prerequisite', async () =>
    operation(
      await admin.callTool('set_binary_log_trust', {
        expectedEnabled: initialTrustEnabled,
        enabled: transitionedTrustEnabled,
        confirmation: confirmation('set_binary_log_trust', enableBinaryLogTrustTarget),
      }),
      'set_binary_log_trust',
    ),
  );
  migrationOperationIds.push(transitionedBinaryLogTrust.operationId);
  assertSafeError(
    await admin.callTool('set_binary_log_trust', {
      expectedEnabled: initialTrustEnabled,
      enabled: initialTrustEnabled,
      confirmation: confirmation('set_binary_log_trust', {
        kind: 'binary_log_trust',
        expected: initialTrustEnabled ? '1' : '0',
        enabled: initialTrustEnabled ? '1' : '0',
      }),
    }),
    'MYSQL_MIGRATION_ADMIN_CONFLICT',
    user,
  );
  const restoreBinaryLogTrustTarget = {
    kind: 'binary_log_trust',
    expected: transitionedTrustEnabled ? '1' : '0',
    enabled: initialTrustEnabled ? '1' : '0',
  };
  const restoredBinaryLogTrust = await runE2ePhase('restore binary-log prerequisite', async () =>
    operation(
      await admin.callTool('set_binary_log_trust', {
        expectedEnabled: transitionedTrustEnabled,
        enabled: initialTrustEnabled,
        confirmation: confirmation('set_binary_log_trust', restoreBinaryLogTrustTarget),
      }),
      'set_binary_log_trust',
    ),
  );
  migrationOperationIds.push(restoredBinaryLogTrust.operationId);
  const restoredBinaryLogTrustState = payload(await admin.callTool('inspect_binary_log_trust', {}));
  if (restoredBinaryLogTrustState.trustFunctionCreatorsEnabled !== initialTrustEnabled) throw fail();

  const columnPrivilegeTable = 'mcp_e2e_migration_column_privileges';
  operation(
    await admin.callTool(
      'create_table',
      tableInput(
        schema,
        columnPrivilegeTable,
        [integerColumn('record_id'), varcharColumn('external_id'), varcharColumn('private_note')],
        ['record_id'],
        'Create isolated column privilege fixture.',
      ),
    ),
    'create_table',
  );
  const bootstrapColumnFixture = await harness.connectBootstrap();
  try {
    await bootstrapColumnFixture.execute(
      `INSERT INTO \`${schema}\`.\`${columnPrivilegeTable}\` (record_id, external_id, private_note) VALUES (?, ?, ?)`,
      [1, 'external', 'private'],
    );
  } finally {
    await bootstrapColumnFixture.end().catch(() => undefined);
  }

  const columnGrantTarget = {
    kind: 'grant',
    principal: `${user}@${host}`,
    scope: 'column',
    schema,
    table: columnPrivilegeTable,
    columns: 'external_id',
    privileges: 'SELECT',
  };
  const columnGrant = await runE2ePhase('grant column privilege', async () =>
    operation(
      await admin.callTool('grant_migration_privileges', {
        user,
        host,
        privileges: ['SELECT'],
        target: { scope: 'column', schema, table: columnPrivilegeTable, columns: ['external_id'] },
        confirmation: confirmation('grant_migration_privileges', columnGrantTarget),
      }),
      'grant_migration_privileges',
    ),
  );
  migrationOperationIds.push(columnGrant.operationId);

  const updateColumnGrantTarget = {
    kind: 'grant',
    principal: `${user}@${host}`,
    scope: 'column',
    schema,
    table: columnPrivilegeTable,
    columns: 'private_note',
    privileges: 'UPDATE',
  };
  const updateColumnGrant = await runE2ePhase('grant unrelated column privilege', async () =>
    operation(
      await admin.callTool('grant_migration_privileges', {
        user,
        host,
        privileges: ['UPDATE'],
        target: { scope: 'column', schema, table: columnPrivilegeTable, columns: ['private_note'] },
        confirmation: confirmation('grant_migration_privileges', updateColumnGrantTarget),
      }),
      'grant_migration_privileges',
    ),
  );
  migrationOperationIds.push(updateColumnGrant.operationId);

  const columnExecutor = await harness.connectMigrationExecutor(schema);
  try {
    const [allowedRows] = await columnExecutor.execute(`SELECT external_id FROM \`${schema}\`.\`${columnPrivilegeTable}\` LIMIT 1`);
    if (!Array.isArray(allowedRows) || allowedRows.length !== 1) throw fail();
    let denied = false;
    try {
      await columnExecutor.execute(`SELECT private_note FROM \`${schema}\`.\`${columnPrivilegeTable}\` LIMIT 1`);
    } catch {
      denied = true;
    }
    if (!denied) throw fail();

    const columnRevokeTarget = { ...columnGrantTarget, kind: 'revoke' };
    const columnRevoke = await runE2ePhase('revoke column privilege', async () =>
      operation(
        await admin.callTool('revoke_migration_privileges', {
          user,
          host,
          privileges: ['SELECT'],
          target: { scope: 'column', schema, table: columnPrivilegeTable, columns: ['external_id'] },
          confirmation: confirmation('revoke_migration_privileges', columnRevokeTarget),
        }),
        'revoke_migration_privileges',
      ),
    );
    migrationOperationIds.push(columnRevoke.operationId);
    let revoked = false;
    try {
      await columnExecutor.execute(`SELECT external_id FROM \`${schema}\`.\`${columnPrivilegeTable}\` LIMIT 1`);
    } catch {
      revoked = true;
    }
    if (!revoked) throw fail();
    await columnExecutor.execute(`UPDATE \`${schema}\`.\`${columnPrivilegeTable}\` SET private_note = ?`, ['retained']);
  } finally {
    await columnExecutor.end().catch(() => undefined);
  }

  const grantTarget = {
    kind: 'grant',
    principal: `${user}@${host}`,
    scope: 'schema',
    schema,
    privileges: 'SELECT',
  };
  const grant = await runE2ePhase('grant schema privilege', async () =>
    operation(
      await admin.callTool('grant_migration_privileges', {
        user,
        host,
        privileges: ['SELECT'],
        target: { scope: 'schema', schema },
        confirmation: confirmation('grant_migration_privileges', grantTarget),
      }),
      'grant_migration_privileges',
    ),
  );
  migrationOperationIds.push(grant.operationId);

  await runE2ePhase('verified TLS migration principal bootstrap', async () => {
    await harness.assertMigrationExecutorUsesCachingSha2Password();
    await harness.assertMigrationExecutorTlsProfile();
  });

  await runE2ePhase('unknown migration grant outcome', async () => {
    // MySQL rejects a global-only privilege at schema scope. The MCP returns the safe fallback for unclassified driver outcomes.
    assertSafeError(
      await admin.callTool('grant_migration_privileges', {
        user,
        host,
        privileges: ['FILE'],
        target: { scope: 'schema', schema },
        confirmation: confirmation('grant_migration_privileges', { ...grantTarget, privileges: 'FILE' }),
      }),
      'MYSQL_MIGRATION_ADMIN_OUTCOME_UNKNOWN',
      schema,
      'VERIFY_STATE_BEFORE_RETRYING',
    );
  });

  assertSafeError(await admin.callTool('create_migration_principal', principalInput), 'MYSQL_MIGRATION_ADMIN_CONFLICT', user);

  const combinations = [
    ['BEFORE', 'INSERT', 'NEW'],
    ['AFTER', 'INSERT', 'NEW'],
    ['BEFORE', 'UPDATE', 'NEW'],
    ['AFTER', 'UPDATE', 'NEW'],
    ['BEFORE', 'DELETE', 'OLD'],
    ['AFTER', 'DELETE', 'OLD'],
  ];

  for (const [timing, event, row] of combinations) {
    const suffix = `${timing.toLowerCase()}_${event.toLowerCase()}`;
    const source = `mcp_e2e_migration_source_${suffix}`;
    const destination = `mcp_e2e_migration_destination_${suffix}`;
    const trigger = `mcp_e2e_migration_${suffix}`;
    operation(
      await admin.callTool(
        'create_table',
        tableInput(schema, source, [integerColumn('record_id'), varcharColumn('status')], ['record_id'], 'Create migration trigger source fixture.'),
      ),
      'create_table',
    );
    operation(
      await admin.callTool(
        'create_table',
        tableInput(
          schema,
          destination,
          [integerColumn('record_id'), varcharColumn('status')],
          ['record_id'],
          'Create migration trigger destination fixture.',
        ),
      ),
      'create_table',
    );
    const target = triggerTarget(schema, source, destination, trigger, timing, event, row);
    const createdTrigger = await runE2ePhase('create ' + timing + ' ' + event + ' trigger', async () =>
      operation(
        await admin.callTool('create_append_only_trigger', {
          trigger,
          timing,
          event,
          source: { schema, table: source },
          destination: { schema, table: destination },
          mappings: [
            { destinationColumn: 'record_id', sourceRow: row, sourceColumn: 'record_id' },
            { destinationColumn: 'status', sourceRow: row, sourceColumn: 'status' },
          ],
          confirmation: confirmation('create_append_only_trigger', target),
        }),
        'create_append_only_trigger',
      ),
    );
    migrationOperationIds.push(createdTrigger.operationId);
    const triggers = payload(await admin.callTool('list_triggers', { schema }));
    if (
      !triggers.metadata.some(
        (item) => item.triggerName === trigger && item.tableName === source && item.actionTiming === timing && item.actionEvent === event,
      )
    )
      throw fail();

    const bootstrap = await harness.connectBootstrap();
    try {
      if (event === 'INSERT') {
        await bootstrap.execute(`INSERT INTO \`${schema}\`.\`${source}\` (record_id, status) VALUES (?, ?)`, [1, 'created']);
      } else if (event === 'UPDATE') {
        await bootstrap.execute(`INSERT INTO \`${schema}\`.\`${source}\` (record_id, status) VALUES (?, ?)`, [1, 'before']);
        await bootstrap.execute(`UPDATE \`${schema}\`.\`${source}\` SET status = ? WHERE record_id = ?`, ['updated', 1]);
      } else {
        await bootstrap.execute(`INSERT INTO \`${schema}\`.\`${source}\` (record_id, status) VALUES (?, ?)`, [1, 'deleted']);
        await bootstrap.execute(`DELETE FROM \`${schema}\`.\`${source}\` WHERE record_id = ?`, [1]);
      }
      const [rows] = await bootstrap.execute(`SELECT record_id, status FROM \`${schema}\`.\`${destination}\` LIMIT 2`);
      const expectedStatus = { INSERT: 'created', UPDATE: 'updated', DELETE: 'deleted' }[event];
      if (!Array.isArray(rows) || rows.length !== 1 || rows[0].record_id !== 1 || rows[0].status !== expectedStatus) throw fail();
    } finally {
      await bootstrap.end().catch(() => undefined);
    }
  }

  const executor = await harness.connectMigrationExecutor(schema);
  try {
    const [rows] = await executor.execute(`SELECT record_id FROM \`${schema}\`.\`mcp_e2e_migration_source_before_insert\` LIMIT 1`);
    if (!Array.isArray(rows) || rows.length !== 1 || rows[0].record_id !== 1) throw fail();
  } finally {
    await executor.end().catch(() => undefined);
  }

  assertMigrationAudits(
    await admin.waitForAuditOperationEvents('migration_administration_attempt', migrationOperationIds),
    migrationOperationIds,
    user,
  );
}
