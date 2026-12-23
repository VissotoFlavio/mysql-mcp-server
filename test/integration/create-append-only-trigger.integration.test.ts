import assert from 'node:assert/strict';
import test from 'node:test';

import { InMemoryTransport, LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/server';
import type { RowDataPacket } from 'mysql2';
import mysql from 'mysql2/promise';

import { loadConnectionConfig } from '../../src/config.js';
import { migrationTriggerTarget } from '../../src/db/migration-trigger-metadata.js';
import { createMigrationAdministrationConfirmation } from '../../src/migration-administration.js';
import { createMcpApplication } from '../../src/server.js';
import { normalizeCreateAppendOnlyTriggerInput } from '../../src/tools/create-append-only-trigger-input.js';
import { approveWrite } from '../approve-write.js';

const confirmationRequired = 'isolated-migration-trigger-create-drop';
const schema = process.env.MYSQL_MIGRATION_TRIGGER_INTEGRATION_SCHEMA;
const enabled =
  process.env.MYSQL_INTEGRATION_TEST === 'true' &&
  process.env.MYSQL_MIGRATION_ADMIN_CREATE_APPEND_ONLY_TRIGGER_INTEGRATION_TEST === 'true' &&
  process.env.MYSQL_MIGRATION_ADMIN_CREATE_APPEND_ONLY_TRIGGER_INTEGRATION_CONFIRM === confirmationRequired &&
  process.env.MYSQL_MIGRATION_ADMIN_CREATE_APPEND_ONLY_TRIGGER_ENABLED === 'true';

interface JsonRpcResponse {
  readonly result?: Record<string, unknown>;
}

function validIntegrationSchema(value: unknown): value is string {
  return typeof value === 'string' && /^mcp_migration_test_[a-z0-9_]{1,43}$/.test(value) && value.length <= 64;
}

function quotedIdentifier(value: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_$]{0,63}$/.test(value)) throw new Error('The integration schema is not an isolated disposable target.');
  return String.fromCharCode(96) + value + String.fromCharCode(96);
}

function connectionOptions() {
  const connectionConfig = loadConnectionConfig();
  return {
    host: connectionConfig.host,
    port: connectionConfig.port,
    database: connectionConfig.database,
    user: connectionConfig.user,
    password: connectionConfig.password,
    ssl: connectionConfig.tls ? { ...connectionConfig.tls } : undefined,
  };
}

test('runs create_append_only_trigger only for a fresh isolated disposable schema', { skip: !enabled }, async () => {
  assert.equal(validIntegrationSchema(schema), true);
  if (schema === undefined) throw new Error('Required integration configuration is unavailable.');

  const setup = await mysql.createConnection(connectionOptions());
  let createdSchema = false;
  try {
    const [schemas] = await setup.query<(RowDataPacket & { schemaName: string })[]>(
      'SELECT SCHEMA_NAME AS schemaName FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ? LIMIT 2',
      [schema],
    );
    assert.deepEqual(schemas, [], 'the disposable schema must be absent before the integration test');
    await setup.query('CREATE SCHEMA ' + quotedIdentifier(schema));
    createdSchema = true;
    await setup.query(
      'CREATE TABLE ' +
        quotedIdentifier(schema) +
        '.' +
        quotedIdentifier('orders') +
        ' (' +
        quotedIdentifier('id') +
        ' BIGINT NOT NULL PRIMARY KEY, ' +
        quotedIdentifier('status') +
        ' VARCHAR(32) NOT NULL)',
    );
    await setup.query(
      'CREATE TABLE ' +
        quotedIdentifier(schema) +
        '.' +
        quotedIdentifier('order_events') +
        ' (' +
        quotedIdentifier('order_id') +
        ' BIGINT NOT NULL, ' +
        quotedIdentifier('status') +
        ' VARCHAR(32) NOT NULL)',
    );
  } catch (error) {
    try {
      if (createdSchema) await setup.query('DROP SCHEMA ' + quotedIdentifier(schema));
    } finally {
      await setup.end();
    }
    throw error;
  }
  await setup.end();

  const application = createMcpApplication();
  const [client, server] = InMemoryTransport.createLinkedPair();
  const pending = new Map<number, (response: JsonRpcResponse) => void>();
  let requestId = 0;
  client.onmessage = (message) => {
    if (approveWrite(client, message)) return;
    if (typeof message === 'object' && message !== null && 'id' in message && typeof message.id === 'number') {
      pending.get(message.id)?.(message as JsonRpcResponse);
      pending.delete(message.id);
    }
  };
  const request = async (method: string, params: Record<string, unknown>) => {
    const id = ++requestId;
    const response = new Promise<JsonRpcResponse>((resolve) => pending.set(id, resolve));
    await client.send({ jsonrpc: '2.0', id, method, params } as never);
    return response;
  };

  try {
    await application.server.connect(server);
    await client.start();
    await request('initialize', {
      protocolVersion: LATEST_PROTOCOL_VERSION,
      capabilities: { elicitation: { form: {} } },
      clientInfo: { name: 'create-append-only-trigger-integration', version: '1' },
    });
    await client.send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} } as never);
    const listed = (await request('tools/list', {})).result?.tools as readonly { name: string }[];
    assert.ok(listed.some(({ name }) => name === 'create_append_only_trigger'));

    const normalized = normalizeCreateAppendOnlyTriggerInput({
      trigger: 'orders_append_event',
      timing: 'AFTER',
      event: 'UPDATE',
      source: { schema, table: 'orders' },
      destination: { schema, table: 'order_events' },
      mappings: [
        { destinationColumn: 'order_id', sourceRow: 'OLD', sourceColumn: 'id' },
        { destinationColumn: 'status', sourceRow: 'NEW', sourceColumn: 'status' },
      ],
      confirmation: 'placeholder',
    });
    const response = await request('tools/call', {
      name: 'create_append_only_trigger',
      arguments: {
        ...normalized,
        confirmation: createMigrationAdministrationConfirmation('create_append_only_trigger', migrationTriggerTarget(normalized)),
      },
    });
    assert.equal(response.result?.isError, undefined);

    const verify = await mysql.createConnection(connectionOptions());
    try {
      const [triggers] = await verify.query<(RowDataPacket & { triggerName: string })[]>(
        'SELECT TRIGGER_NAME AS triggerName FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ? AND TRIGGER_NAME = ? LIMIT 2',
        [schema, 'orders_append_event'],
      );
      assert.deepEqual(triggers, [{ triggerName: 'orders_append_event' }]);
      await verify.query(
        'INSERT INTO ' +
          quotedIdentifier(schema) +
          '.' +
          quotedIdentifier('orders') +
          ' (' +
          quotedIdentifier('id') +
          ', ' +
          quotedIdentifier('status') +
          ") VALUES (1, 'created')",
      );
      await verify.query(
        'UPDATE ' +
          quotedIdentifier(schema) +
          '.' +
          quotedIdentifier('orders') +
          ' SET ' +
          quotedIdentifier('status') +
          " = 'updated' WHERE " +
          quotedIdentifier('id') +
          ' = 1',
      );
      const [events] = await verify.query<(RowDataPacket & { orderId: number; status: string })[]>(
        'SELECT ' +
          quotedIdentifier('order_id') +
          ' AS orderId, ' +
          quotedIdentifier('status') +
          ' AS status FROM ' +
          quotedIdentifier(schema) +
          '.' +
          quotedIdentifier('order_events'),
      );
      assert.deepEqual(events, [{ orderId: 1, status: 'updated' }]);
    } finally {
      await verify.end();
    }
  } finally {
    try {
      await application.close();
    } finally {
      const cleanup = await mysql.createConnection(connectionOptions());
      try {
        if (createdSchema) await cleanup.query('DROP SCHEMA ' + quotedIdentifier(schema));
      } finally {
        await cleanup.end();
      }
    }
  }
});
