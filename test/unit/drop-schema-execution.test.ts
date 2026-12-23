import assert from 'node:assert/strict';
import test from 'node:test';

import { InMemoryTransport, LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/server';

import { createMcpApplication } from '../../src/server.js';
import { approveWrite } from '../approve-write.js';

import { validEnvironment } from './fixtures.js';

interface Response {
  readonly result?: Record<string, unknown>;
}

async function connect(application: ReturnType<typeof createMcpApplication>) {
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
    clientInfo: { name: 'drop-schema-unit-test', version: '1' },
  });
  await client.send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} } as never);
  return { request };
}

test('drop_schema executes directly, validates metadata, and verifies the result', async () => {
  let dropped = false;
  let executeCalls = 0;
  const application = createMcpApplication({
    environment: validEnvironment({ MYSQL_DDL_ENABLED: 'false', MYSQL_DDL_DROP_SCHEMA_ALLOWLIST: 'not-used' }),
    driver: {
      createPool: () => {
        const query = async (options: { sql: string }) => {
          if (options.sql.includes('SCHEMATA')) return [dropped ? [] : [{ schemaName: 'isolated' }], []];
          if (options.sql.includes('TABLES'))
            return [
              [{ objectName: 'orders', objectType: 'BASE TABLE', engine: 'InnoDB', creationIdentity: 'table-orders-v1', durableIdentity: '101' }],
              [],
            ];
          return [[], []];
        };
        return {
          query,
          async getConnection() {
            return {
              query,
              async execute(options: { sql: string }) {
                executeCalls += 1;
                dropped = true;
                assert.equal(options.sql, 'DROP SCHEMA `isolated`');
                return [{ affectedRows: 5, warningStatus: 0 }, []];
              },
              release() {},
            };
          },
          async end() {},
        } as never;
      },
    },
  });
  const client = await connect(application);
  try {
    const response = await client.request('tools/call', { name: 'drop_schema', arguments: { schema: 'isolated', reason: 'Remove retired schema.' } });
    assert.equal((response.result?.structuredContent as { operation: string }).operation, 'drop_schema');
    assert.equal(executeCalls, 1);
  } finally {
    await application.close();
  }
});
