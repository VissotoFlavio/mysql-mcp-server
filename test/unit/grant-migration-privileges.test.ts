import assert from 'node:assert/strict';
import test from 'node:test';

import { InMemoryTransport, LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/server';

import { buildGrantMigrationPrivilegesStatement, buildRevokeMigrationPrivilegesStatement } from '../../src/db/migration-grant-builder.js';
import { migrationGrantTarget, migrationRevokeTarget } from '../../src/db/migration-grant-metadata.js';
import { createMigrationAdministrationConfirmation } from '../../src/migration-administration.js';
import { createMcpApplication } from '../../src/server.js';
import {
  GrantMigrationPrivilegesInputValidationError,
  normalizeGrantMigrationPrivilegesInput,
  type GrantMigrationPrivilegesInput,
} from '../../src/tools/grant-migration-privileges-input.js';
import { approveWrite } from '../approve-write.js';

import { validEnvironment } from './fixtures.js';

interface Response {
  readonly result?: Record<string, unknown>;
}

interface ConnectedApplicationOptions {
  readonly principalRows?: unknown;
  readonly schemaRows?: unknown;
  readonly tableRows?: unknown;
  readonly columnRows?: unknown;
  readonly revokeEnabled?: boolean;
  readonly execute?: () => Promise<unknown> | unknown;
}

const user = 'migration_executor';
const host = '%';
const schema = 'app';
const privileges = ['select', 'alter'];

function input(overrides: Partial<GrantMigrationPrivilegesInput> = {}): GrantMigrationPrivilegesInput {
  const candidate = {
    user,
    host,
    privileges,
    target: { scope: 'schema' as const, schema },
    confirmation: 'placeholder',
    ...overrides,
  };
  const normalized = normalizeGrantMigrationPrivilegesInput(candidate);
  return Object.freeze({
    ...normalized,
    confirmation: createMigrationAdministrationConfirmation('grant_migration_privileges', migrationGrantTarget(normalized)),
  });
}

async function connectedApplication(options: ConnectedApplicationOptions = {}) {
  const auditLines: string[] = [];
  let executeOptions: unknown;
  let executeCalls = 0;
  const application = createMcpApplication({
    environment: validEnvironment({
      MYSQL_MIGRATION_ADMIN_GRANT_PRIVILEGES_ENABLED: 'true',
      MYSQL_MIGRATION_ADMIN_REVOKE_PRIVILEGES_ENABLED: options.revokeEnabled === true ? 'true' : 'false',
    }),
    migrationAdministrationAuditWriter: (line) => auditLines.push(line),
    driver: {
      createPool: () =>
        ({
          async query(query: { sql: string }, values?: unknown) {
            if (query.sql === 'SELECT CURRENT_USER() AS effectivePrincipal') return [[{ effectivePrincipal: 'migration_admin@localhost' }], []];
            if (query.sql.includes('FROM mysql.user')) {
              assert.deepEqual(values, [user, host]);
              return [options.principalRows ?? [{ user, host }], []];
            }
            if (query.sql.includes('FROM information_schema.SCHEMATA')) {
              assert.deepEqual(values, [schema]);
              return [options.schemaRows ?? [{ schemaName: schema }], []];
            }
            if (query.sql.includes('FROM information_schema.TABLES')) {
              assert.deepEqual(values, [schema, 'orders']);
              return [options.tableRows ?? [{ schemaName: schema, tableName: 'orders' }], []];
            }
            if (query.sql.includes('FROM information_schema.COLUMNS')) {
              assert.deepEqual(values, [schema, 'orders', 'external_id']);
              return [options.columnRows ?? [{ schemaName: schema, tableName: 'orders', columnName: 'external_id' }], []];
            }
            assert.fail(`unexpected query ${query.sql}`);
          },
          async execute(receivedOptions: unknown) {
            executeCalls += 1;
            executeOptions = receivedOptions;
            return (options.execute === undefined ? [{ affectedRows: 0, warningStatus: 0 }, []] : await options.execute()) as never;
          },
          async end() {},
        }) as never,
    },
  });
  const [client, server] = InMemoryTransport.createLinkedPair();
  const pending = new Map<number, (response: Response) => void>();
  let requestId = 0;
  client.onmessage = (message) => {
    if (approveWrite(client, message)) return;
    if (typeof message === 'object' && message !== null && 'id' in message && typeof message.id === 'number') {
      pending.get(message.id)?.(message as Response);
      pending.delete(message.id);
    }
  };
  const request = async (method: string, params: Record<string, unknown>) => {
    const id = ++requestId;
    const response = new Promise<Response>((resolve) => pending.set(id, resolve));
    await client.send({ jsonrpc: '2.0', id, method, params } as never);
    return response;
  };
  await application.server.connect(server);
  await client.start();
  await request('initialize', {
    protocolVersion: LATEST_PROTOCOL_VERSION,
    capabilities: { elicitation: { form: {} } },
    clientInfo: { name: 'grant-test', version: '1' },
  });
  await client.send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} } as never);
  return {
    application,
    request,
    auditLines,
    get executeOptions() {
      return executeOptions;
    },
    get executeCalls() {
      return executeCalls;
    },
  };
}

test('accepts structurally valid MySQL privilege names without a business allowlist', () => {
  const normalized = normalizeGrantMigrationPrivilegesInput(input({ privileges: ['select', 'create temporary tables', 'system_variables_admin'] }));
  assert.deepEqual(normalized.privileges, ['SELECT', 'CREATE TEMPORARY TABLES', 'SYSTEM_VARIABLES_ADMIN']);
  assert.throws(
    () => normalizeGrantMigrationPrivilegesInput(input({ privileges: ['SELECT; DROP USER'] })),
    GrantMigrationPrivilegesInputValidationError,
  );
});

test('builds canonical schema, table, and column GRANT statements without accepting SQL fragments', () => {
  assert.equal(buildGrantMigrationPrivilegesStatement(input()).sql, "GRANT SELECT, ALTER ON `app`.* TO 'migration_executor'@'%'");
  const tableInput = input({ target: { scope: 'table', schema, table: 'orders' } });
  assert.equal(buildGrantMigrationPrivilegesStatement(tableInput).sql, "GRANT SELECT, ALTER ON `app`.`orders` TO 'migration_executor'@'%'");
  const columnInput = input({ target: { scope: 'column', schema, table: 'orders', columns: ['external_id'] }, privileges: ['select'] });
  assert.equal(buildGrantMigrationPrivilegesStatement(columnInput).sql, "GRANT SELECT (`external_id`) ON `app`.`orders` TO 'migration_executor'@'%'");
  assert.equal(
    buildRevokeMigrationPrivilegesStatement(columnInput).sql,
    "REVOKE SELECT (`external_id`) ON `app`.`orders` FROM 'migration_executor'@'%'",
  );
});

test('grants and revokes one exact column privilege with distinct confirmations and redacted audit data', async () => {
  const columnInput = input({ target: { scope: 'column', schema, table: 'orders', columns: ['external_id'] }, privileges: ['select'] });
  const context = await connectedApplication({ revokeEnabled: true });
  try {
    const grant = await context.request('tools/call', { name: 'grant_migration_privileges', arguments: columnInput });
    assert.equal(grant.result?.isError, undefined);
    assert.deepEqual(context.executeOptions, { sql: "GRANT SELECT (`external_id`) ON `app`.`orders` TO 'migration_executor'@'%'", timeout: 30_000 });

    const revokeInput = Object.freeze({
      ...columnInput,
      confirmation: createMigrationAdministrationConfirmation('revoke_migration_privileges', migrationRevokeTarget(columnInput)),
    });
    const revoke = await context.request('tools/call', { name: 'revoke_migration_privileges', arguments: revokeInput });
    assert.equal(revoke.result?.isError, undefined);
    assert.deepEqual(context.executeOptions, {
      sql: "REVOKE SELECT (`external_id`) ON `app`.`orders` FROM 'migration_executor'@'%'",
      timeout: 30_000,
    });
    assert.deepEqual((revoke.result?.structuredContent as Record<string, unknown>).target, {
      scope: 'column',
      schema: 'app',
      table: 'orders',
      columns: ['external_id'],
    });
    assert.doesNotMatch(JSON.stringify({ grant, revoke, audit: context.auditLines }), /migration_admin@localhost|GRANT|REVOKE/);
  } finally {
    await context.application.close();
  }
});

test('grants privileges to one existing principal on one existing schema with redacted audit data', async () => {
  const context = await connectedApplication();
  try {
    const response = await context.request('tools/call', { name: 'grant_migration_privileges', arguments: input() });
    assert.equal(response.result?.isError, undefined);
    assert.deepEqual(context.executeOptions, { sql: "GRANT SELECT, ALTER ON `app`.* TO 'migration_executor'@'%'", timeout: 30_000 });
    assert.deepEqual((response.result?.structuredContent as Record<string, unknown>).privileges, ['SELECT', 'ALTER']);
    assert.deepEqual((response.result?.structuredContent as Record<string, unknown>).target, { scope: 'schema', schema: 'app' });
    assert.doesNotMatch(JSON.stringify(response), /GRANT|migration_admin@localhost/);
    assert.equal(context.auditLines.length, 2);
    assert.doesNotMatch(context.auditLines.join('\n'), /GRANT|migration_admin@localhost|migration_executor@%|SELECT|ALTER/);
  } finally {
    await context.application.close();
  }
});

test('rejects absent principals or targets before the GRANT driver path', async () => {
  const absentPrincipal = await connectedApplication({ principalRows: [] });
  try {
    const response = await absentPrincipal.request('tools/call', { name: 'grant_migration_privileges', arguments: input() });
    assert.equal(response.result?.isError, true);
    assert.equal((response.result?.structuredContent as Record<string, unknown>).code, 'MYSQL_MIGRATION_ADMIN_CONFLICT');
    assert.equal(absentPrincipal.executeCalls, 0);
  } finally {
    await absentPrincipal.application.close();
  }

  const absentTarget = await connectedApplication({ schemaRows: [] });
  try {
    const response = await absentTarget.request('tools/call', { name: 'grant_migration_privileges', arguments: input() });
    assert.equal(response.result?.isError, true);
    assert.equal((response.result?.structuredContent as Record<string, unknown>).code, 'MYSQL_MIGRATION_ADMIN_CONFLICT');
    assert.equal(absentTarget.executeCalls, 0);
  } finally {
    await absentTarget.application.close();
  }
});

test('returns safe denial and unknown-outcome contracts without raw driver text or retry', async () => {
  const denied = await connectedApplication({
    execute: () => {
      throw Object.assign(new Error('permission denied for secret grant details'), { code: 'ER_ACCESS_DENIED_ERROR' });
    },
  });
  try {
    const response = await denied.request('tools/call', { name: 'grant_migration_privileges', arguments: input() });
    assert.equal(response.result?.isError, true);
    assert.equal((response.result?.structuredContent as Record<string, unknown>).code, 'MYSQL_MIGRATION_ADMIN_PERMISSION_DENIED');
    assert.doesNotMatch(JSON.stringify(response), /secret grant details/);
  } finally {
    await denied.application.close();
  }

  const unknown = await connectedApplication({
    execute: () => {
      throw Object.assign(new Error('socket timed out after secret grant details'), { code: 'ETIMEDOUT' });
    },
  });
  try {
    const response = await unknown.request('tools/call', { name: 'grant_migration_privileges', arguments: input() });
    assert.equal(response.result?.isError, true);
    assert.equal((response.result?.structuredContent as Record<string, unknown>).code, 'MYSQL_MIGRATION_ADMIN_OUTCOME_UNKNOWN');
    assert.equal((response.result?.structuredContent as Record<string, unknown>).retryAdvice, 'VERIFY_STATE_BEFORE_RETRYING');
    assert.equal(unknown.executeCalls, 1);
    assert.doesNotMatch(JSON.stringify(response), /secret grant details/);
  } finally {
    await unknown.application.close();
  }
});

test('returns a deterministic sanitized conflict when a revoke has no matching grant', async () => {
  const context = await connectedApplication({
    revokeEnabled: true,
    execute: () => {
      throw Object.assign(new Error('There is no such grant defined for secret-principal.'), { code: 'ER_NONEXISTING_GRANT' });
    },
  });
  try {
    const columnInput = input({ target: { scope: 'column', schema, table: 'orders', columns: ['external_id'] }, privileges: ['select'] });
    const revokeInput = Object.freeze({
      ...columnInput,
      confirmation: createMigrationAdministrationConfirmation('revoke_migration_privileges', migrationRevokeTarget(columnInput)),
    });
    const response = await context.request('tools/call', { name: 'revoke_migration_privileges', arguments: revokeInput });
    assert.equal(response.result?.isError, true);
    assert.equal((response.result?.structuredContent as Record<string, unknown>).code, 'MYSQL_MIGRATION_ADMIN_CONFLICT');
    assert.equal(context.executeCalls, 1);
    assert.doesNotMatch(JSON.stringify(response), /secret-principal|There is no such grant/);
  } finally {
    await context.application.close();
  }
});
