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
  await application.server.connect(server);
  await client.start();
  const request = async (method: string, params: Record<string, unknown>) => {
    const id = ++requestId;
    const response = new Promise<Response>((resolve) => pending.set(id, resolve));
    await client.send({ jsonrpc: '2.0', id, method, params } as never);
    return response;
  };
  await request('initialize', {
    protocolVersion: LATEST_PROTOCOL_VERSION,
    capabilities: { elicitation: { form: {} } },
    clientInfo: { name: 'drop-table-unit-test', version: '1' },
  });
  await client.send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} } as never);
  return { request };
}

test('advertises and executes drop_table directly despite legacy capability values', async () => {
  let executed = false;
  let executeCalls = 0;
  const application = createMcpApplication({
    environment: validEnvironment({ MYSQL_DDL_ENABLED: 'false', MYSQL_DDL_DROP_TABLE_ENABLED: 'false' }),
    driver: {
      createPool: () =>
        ({
          async query(options: { sql: string }) {
            if (options.sql.includes('KEY_COLUMN_USAGE') || options.sql.includes('VIEW_TABLE_USAGE') || options.sql.includes('TRIGGERS'))
              return [[], []];
            return executed
              ? [[], []]
              : [
                  [
                    {
                      schemaName: 'app',
                      tableName: 'orders',
                      tableType: 'BASE TABLE',
                      createTime: '2026-11-09 20:00:00',
                      columnName: 'id',
                      dataType: 'bigint',
                      isNullable: 'NO',
                      columnKey: 'PRI',
                    },
                  ],
                  [],
                ];
          },
          async execute(options: { sql: string }) {
            executeCalls += 1;
            assert.equal(options.sql, 'DROP TABLE `app`.`orders`');
            executed = true;
            return [{ affectedRows: 0, warningStatus: 0 }, []];
          },
          async end() {},
        }) as never,
    },
  });
  const client = await connect(application);
  try {
    const tools = (await client.request('tools/list', {})).result?.tools as readonly { name: string }[];
    assert.ok(tools.some(({ name }) => name === 'drop_table'));
    const response = await client.request('tools/call', {
      name: 'drop_table',
      arguments: { schema: 'app', table: 'orders', reason: 'Remove the retired table.' },
    });
    assert.equal(response.result?.isError, undefined);
    assert.equal((response.result?.structuredContent as { operation: string }).operation, 'drop_table');
    assert.equal(executeCalls, 1);
  } finally {
    await application.close();
  }
});
