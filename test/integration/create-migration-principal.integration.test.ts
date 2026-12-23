import assert from 'node:assert/strict';
import test from 'node:test';

import { InMemoryTransport, LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/server';
import type { RowDataPacket } from 'mysql2';
import mysql from 'mysql2/promise';

import { loadConnectionConfig } from '../../src/config.js';
import { createMigrationAdministrationConfirmation } from '../../src/migration-administration.js';
import { createMcpApplication } from '../../src/server.js';
import { approveWrite } from '../approve-write.js';

const confirmationRequired = 'isolated-migration-principal-create-drop';
const user = process.env.MYSQL_MIGRATION_ADMIN_INTEGRATION_USER;
const host = process.env.MYSQL_MIGRATION_ADMIN_INTEGRATION_HOST;
const credentialReference = process.env.MYSQL_MIGRATION_ADMIN_INTEGRATION_CREDENTIAL_REFERENCE;
const enabled =
  process.env.MYSQL_INTEGRATION_TEST === 'true' &&
  process.env.MYSQL_MIGRATION_ADMIN_CREATE_PRINCIPAL_INTEGRATION_TEST === 'true' &&
  process.env.MYSQL_MIGRATION_ADMIN_CREATE_PRINCIPAL_INTEGRATION_CONFIRM === confirmationRequired &&
  process.env.MYSQL_MIGRATION_ADMIN_CREATE_PRINCIPAL_ENABLED === 'true';

interface JsonRpcResponse {
  readonly result?: Record<string, unknown>;
}

function validIntegrationTarget(candidateUser: unknown, candidateHost: unknown): candidateUser is string {
  return (
    typeof candidateUser === 'string' &&
    typeof candidateHost === 'string' &&
    /^mcp_migration_test_[a-z0-9_]{1,13}$/.test(candidateUser) &&
    /^[A-Za-z0-9%_][A-Za-z0-9.%_:-]{0,254}$/.test(candidateHost)
  );
}

function validCredentialReference(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(value);
}

function createDropUserStatement(targetUser: string, targetHost: string): string {
  if (!validIntegrationTarget(targetUser, targetHost)) throw new Error('The integration target is not an isolated disposable principal.');
  return `DROP USER '${targetUser}'@'${targetHost}'`;
}

test('runs create_migration_principal only for a fresh isolated disposable principal', { skip: !enabled }, async () => {
  assert.equal(validIntegrationTarget(user, host), true);
  assert.equal(validCredentialReference(credentialReference), true);
  if (user === undefined || host === undefined || credentialReference === undefined)
    throw new Error('Required integration configuration is unavailable.');

  const connectionConfig = loadConnectionConfig();
  const preflight = await mysql.createConnection({
    host: connectionConfig.host,
    port: connectionConfig.port,
    database: connectionConfig.database,
    user: connectionConfig.user,
    password: connectionConfig.password,
    ssl: connectionConfig.tls ? { ...connectionConfig.tls } : undefined,
  });
  let wasAbsentBeforeTest = false;
  try {
    const [existing] = await preflight.query<(RowDataPacket & { user: string; host: string })[]>(
      'SELECT User AS user, Host AS host FROM mysql.user WHERE User = ? AND Host = ? LIMIT 2',
      [user, host],
    );
    assert.deepEqual(existing, [], 'the disposable principal must be absent before the integration test');
    wasAbsentBeforeTest = true;
  } finally {
    await preflight.end();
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
      clientInfo: { name: 'create-migration-principal-integration', version: '1' },
    });
    await client.send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} } as never);
    const listed = (await request('tools/list', {})).result?.tools as readonly { name: string }[];
    assert.ok(listed.some(({ name }) => name === 'create_migration_principal'));

    const response = await request('tools/call', {
      name: 'create_migration_principal',
      arguments: {
        user,
        host,
        credentialReference,
        confirmation: createMigrationAdministrationConfirmation('create_migration_principal', { kind: 'principal', principal: `${user}@${host}` }),
      },
    });
    assert.equal(response.result?.isError, undefined);
    assert.deepEqual((response.result?.structuredContent as { target?: unknown }).target, { user, host });
  } finally {
    try {
      await application.close();
    } finally {
      if (wasAbsentBeforeTest) {
        const cleanup = await mysql.createConnection({
          host: connectionConfig.host,
          port: connectionConfig.port,
          database: connectionConfig.database,
          user: connectionConfig.user,
          password: connectionConfig.password,
          ssl: connectionConfig.tls ? { ...connectionConfig.tls } : undefined,
        });
        try {
          const [remaining] = await cleanup.query<(RowDataPacket & { user: string; host: string })[]>(
            'SELECT User AS user, Host AS host FROM mysql.user WHERE User = ? AND Host = ? LIMIT 2',
            [user, host],
          );
          if (remaining.length === 1 && remaining[0]?.user === user && remaining[0]?.host === host) {
            await cleanup.query(createDropUserStatement(user, host));
          } else {
            assert.deepEqual(remaining, []);
          }
        } finally {
          await cleanup.end();
        }
      }
    }
  }
});
