import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { InMemoryTransport, LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';

import { bindTransportLifecycle, createMcpApplication } from '../../src/server.js';

import { validEnvironment } from './fixtures.js';

test('creates an MCP stdio server and retains ownership of the database pool lifecycle', async () => {
  let poolClosed = false;
  const application = createMcpApplication({
    environment: validEnvironment(),
    driver: {
      createPool: () =>
        ({
          async query() {
            return [[]];
          },
          async end() {
            poolClosed = true;
          },
        }) as never,
    },
  });
  const transport = new StdioServerTransport(new PassThrough(), new PassThrough());

  await application.server.connect(transport);
  await application.close();
  assert.equal(poolClosed, true);
  assert.deepEqual(application.migrationAdministration.enabled, {
    create_migration_principal: false,
    grant_migration_privileges: false,
    revoke_migration_privileges: false,
    inspect_binary_log_trust: false,
    set_binary_log_trust: false,
    create_append_only_trigger: false,
  });
});

test('closes the MySQL pool once when the stdio input ends', { timeout: 2_000 }, async () => {
  let poolCloseCount = 0;
  let notifyClosed: (() => void) | undefined;
  const poolClosed = new Promise<void>((resolve) => {
    notifyClosed = resolve;
  });
  const application = createMcpApplication({
    environment: validEnvironment(),
    driver: {
      createPool: () =>
        ({
          async query() {
            return [[]];
          },
          async end() {
            poolCloseCount += 1;
            notifyClosed?.();
          },
        }) as never,
    },
  });
  const input = new PassThrough();
  const transport = new StdioServerTransport(input, new PassThrough());
  const lifecycle = bindTransportLifecycle(application, transport);

  await application.server.connect(transport);
  input.end();
  await poolClosed;
  await Promise.all([lifecycle.close(), lifecycle.close()]);
  assert.equal(poolCloseCount, 1);
});

test('advertises structured write tools even when legacy capability variables are false', async () => {
  const application = createMcpApplication({
    environment: validEnvironment({
      MYSQL_DML_ENABLED: 'false',
      MYSQL_DDL_ENABLED: 'false',
      MYSQL_DDL_DROP_TABLE_ENABLED: 'false',
      MYSQL_DDL_TRUNCATE_TABLE_ENABLED: 'false',
      MYSQL_DDL_DROP_SCHEMA_ENABLED: 'false',
    }),
    driver: {
      createPool: () =>
        ({
          async query() {
            return [[]];
          },
          async end() {},
        }) as never,
    },
  });
  const [client, server] = InMemoryTransport.createLinkedPair();
  let response: { readonly result?: { readonly tools?: readonly { readonly name?: string }[] } } | undefined;
  const responseReady = new Promise<void>((resolve) => {
    client.onmessage = (message) => {
      if (typeof message === 'object' && message !== null && 'id' in message && message.id === 2) {
        response = message as typeof response;
        resolve();
      }
    };
  });

  await application.server.connect(server);
  await client.start();
  await client.send({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'server-test', version: '1' } },
  } as never);
  await client.send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} } as never);
  await client.send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} } as never);
  await responseReady;

  const names = new Set(response?.result?.tools?.map((tool) => tool.name));
  for (const name of [
    'insert_rows',
    'update_rows',
    'delete_rows',
    'create_table',
    'drop_table',
    'drop_schema',
    'truncate_table',
    'alter_table_drop_column',
  ]) {
    assert.equal(names.has(name), true, `${name} should be advertised`);
  }
  for (const name of [
    'create_migration_principal',
    'grant_migration_privileges',
    'revoke_migration_privileges',
    'inspect_binary_log_trust',
    'set_binary_log_trust',
    'create_append_only_trigger',
  ]) {
    assert.equal(names.has(name), false, `${name} must remain unavailable until its task registers it`);
  }
  await application.close();
});

test('rejects malformed migration-administration configuration before constructing the database pool', () => {
  assert.throws(
    () => createMcpApplication({ environment: validEnvironment({ MYSQL_MIGRATION_ADMIN_CREATE_PRINCIPAL_ENABLED: 'true' }) }),
    /migration-administration configuration is invalid/u,
  );
});
