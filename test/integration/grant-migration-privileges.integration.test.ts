import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';

import { InMemoryTransport, LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/server';
import type { RowDataPacket } from 'mysql2';
import mysql from 'mysql2/promise';

import { loadConnectionConfig } from '../../src/config.js';
import { migrationGrantTarget, migrationRevokeTarget } from '../../src/db/migration-grant-metadata.js';
import { createMigrationAdministrationConfirmation } from '../../src/migration-administration.js';
import { createMcpApplication } from '../../src/server.js';
import { normalizeGrantMigrationPrivilegesInput } from '../../src/tools/grant-migration-privileges-input.js';
import { normalizeRevokeMigrationPrivilegesInput } from '../../src/tools/revoke-migration-privileges-input.js';
import { approveWrite } from '../approve-write.js';

const confirmationRequired = 'isolated-migration-grant-create-revoke-drop';
const schema = process.env.MYSQL_MIGRATION_GRANT_INTEGRATION_SCHEMA;
const user = process.env.MYSQL_MIGRATION_GRANT_INTEGRATION_USER;
const host = process.env.MYSQL_MIGRATION_GRANT_INTEGRATION_HOST;
const enabled =
  process.env.MYSQL_INTEGRATION_TEST === 'true' &&
  process.env.MYSQL_MIGRATION_ADMIN_GRANT_PRIVILEGES_INTEGRATION_TEST === 'true' &&
  process.env.MYSQL_MIGRATION_ADMIN_GRANT_PRIVILEGES_INTEGRATION_CONFIRM === confirmationRequired &&
  process.env.MYSQL_MIGRATION_ADMIN_GRANT_PRIVILEGES_ENABLED === 'true' &&
  process.env.MYSQL_MIGRATION_ADMIN_REVOKE_PRIVILEGES_ENABLED === 'true';

interface JsonRpcResponse {
  readonly result?: Record<string, unknown>;
}

function validIntegrationSchema(value: unknown): value is string {
  return typeof value === 'string' && /^mcp_migration_test_[a-z0-9_]{1,43}$/.test(value) && value.length <= 64;
}

function validIntegrationPrincipal(candidateUser: unknown, candidateHost: unknown): candidateUser is string {
  return (
    typeof candidateUser === 'string' &&
    typeof candidateHost === 'string' &&
    /^mcp_migration_test_[a-z0-9_]{1,13}$/.test(candidateUser) &&
    /^[A-Za-z0-9%_][A-Za-z0-9.%_:-]{0,254}$/.test(candidateHost)
  );
}

function quotedIdentifier(value: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_$]{0,63}$/.test(value)) throw new Error('The integration schema is not an isolated disposable target.');
  return `\`${value}\``;
}

function accountSql(value: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._$-]{0,31}$/.test(value) && !/^[A-Za-z0-9%_][A-Za-z0-9.%_:-]{0,254}$/.test(value))
    throw new Error('The integration account value is invalid.');
  return `'${value}'`;
}

test('runs grant_migration_privileges only for fresh isolated disposable schema and principal', { skip: !enabled }, async () => {
  assert.equal(validIntegrationSchema(schema), true);
  assert.equal(validIntegrationPrincipal(user, host), true);
  if (schema === undefined || user === undefined || host === undefined) throw new Error('Required integration configuration is unavailable.');
  const table = 'mcp_migration_test_column_privileges';
  const principalPassword = randomUUID();

  const connectionConfig = loadConnectionConfig();
  const setup = await mysql.createConnection({
    host: connectionConfig.host,
    port: connectionConfig.port,
    database: connectionConfig.database,
    user: connectionConfig.user,
    password: connectionConfig.password,
    ssl: connectionConfig.tls ? { ...connectionConfig.tls } : undefined,
  });
  let createdSchema = false;
  let createdPrincipal = false;
  try {
    const [schemas] = await setup.query<(RowDataPacket & { schemaName: string })[]>(
      'SELECT SCHEMA_NAME AS schemaName FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ? LIMIT 2',
      [schema],
    );
    const [principals] = await setup.query<(RowDataPacket & { user: string; host: string })[]>(
      'SELECT User AS user, Host AS host FROM mysql.user WHERE User = ? AND Host = ? LIMIT 2',
      [user, host],
    );
    assert.deepEqual(schemas, [], 'the disposable schema must be absent before the integration test');
    assert.deepEqual(principals, [], 'the disposable principal must be absent before the integration test');
    await setup.query(`CREATE SCHEMA ${quotedIdentifier(schema)}`);
    createdSchema = true;
    await setup.query(`CREATE TABLE ${quotedIdentifier(schema)}.${quotedIdentifier(table)} (allowed_value INT NOT NULL, denied_value INT NOT NULL)`);
    await setup.execute(`CREATE USER ${accountSql(user)}@${accountSql(host)} IDENTIFIED BY ?`, [principalPassword]);
    createdPrincipal = true;
  } catch (error) {
    const cleanup = await mysql.createConnection({
      host: connectionConfig.host,
      port: connectionConfig.port,
      database: connectionConfig.database,
      user: connectionConfig.user,
      password: connectionConfig.password,
      ssl: connectionConfig.tls ? { ...connectionConfig.tls } : undefined,
    });
    try {
      if (createdPrincipal) await cleanup.query(`DROP USER ${accountSql(user)}@${accountSql(host)}`);
      if (createdSchema) await cleanup.query(`DROP SCHEMA ${quotedIdentifier(schema)}`);
    } finally {
      await cleanup.end();
    }
    throw error;
  } finally {
    await setup.end();
  }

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
      clientInfo: { name: 'grant-migration-privileges-integration', version: '1' },
    });
    await client.send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} } as never);
    const listed = (await request('tools/list', {})).result?.tools as readonly { name: string }[];
    assert.ok(listed.some(({ name }) => name === 'grant_migration_privileges'));

    const normalized = normalizeGrantMigrationPrivilegesInput({
      user,
      host,
      privileges: ['SELECT'],
      target: { scope: 'column', schema, table, columns: ['allowed_value'] },
      confirmation: 'placeholder',
    });
    const response = await request('tools/call', {
      name: 'grant_migration_privileges',
      arguments: {
        ...normalized,
        confirmation: createMigrationAdministrationConfirmation('grant_migration_privileges', migrationGrantTarget(normalized)),
      },
    });
    assert.equal(response.result?.isError, undefined);
    assert.deepEqual((response.result?.structuredContent as { target?: unknown }).target, {
      scope: 'column',
      schema,
      table,
      columns: ['allowed_value'],
    });

    const executor = await mysql.createConnection({
      host: connectionConfig.host,
      port: connectionConfig.port,
      database: schema,
      user,
      password: principalPassword,
      ssl: connectionConfig.tls ? { ...connectionConfig.tls } : undefined,
    });
    try {
      await executor.query(`SELECT allowed_value FROM ${quotedIdentifier(table)} LIMIT 1`);
      await assert.rejects(() => executor.query(`SELECT denied_value FROM ${quotedIdentifier(table)} LIMIT 1`));

      const revoke = normalizeRevokeMigrationPrivilegesInput({
        user,
        host,
        privileges: ['SELECT'],
        target: { scope: 'column', schema, table, columns: ['allowed_value'] },
        confirmation: 'placeholder',
      });
      const revokeResponse = await request('tools/call', {
        name: 'revoke_migration_privileges',
        arguments: {
          ...revoke,
          confirmation: createMigrationAdministrationConfirmation('revoke_migration_privileges', migrationRevokeTarget(revoke)),
        },
      });
      assert.equal(revokeResponse.result?.isError, undefined);
      await assert.rejects(() => executor.query(`SELECT allowed_value FROM ${quotedIdentifier(table)} LIMIT 1`));
    } finally {
      await executor.end();
    }
  } finally {
    try {
      await application.close();
    } finally {
      const cleanup = await mysql.createConnection({
        host: connectionConfig.host,
        port: connectionConfig.port,
        database: connectionConfig.database,
        user: connectionConfig.user,
        password: connectionConfig.password,
        ssl: connectionConfig.tls ? { ...connectionConfig.tls } : undefined,
      });
      try {
        if (createdPrincipal) await cleanup.query(`DROP USER ${accountSql(user)}@${accountSql(host)}`);
        if (createdSchema) await cleanup.query(`DROP SCHEMA ${quotedIdentifier(schema)}`);
      } finally {
        await cleanup.end();
      }
    }
  }
});
