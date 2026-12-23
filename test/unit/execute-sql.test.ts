import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';

import { InMemoryTransport, LATEST_PROTOCOL_VERSION, type McpServer, type ServerContext } from '@modelcontextprotocol/server';

import { createMcpApplication } from '../../src/server.js';
import { requestWriteApproval } from '../../src/write-approval.js';

import { validEnvironment } from './fixtures.js';

async function run(sql: string, action: string, fail = false, contexts: Record<string, unknown>[] = [{}]) {
  const prompts: unknown[] = [];
  const calls: string[] = [];
  let destroyed = 0;
  const app = createMcpApplication({
    environment: validEnvironment(),
    driver: {
      createPool(options) {
        assert.equal(options.multipleStatements, false);
        assert.deepEqual(options.flags, ['-LOCAL_FILES']);
        return {
          async end() {},
          async getConnection() {
            return {
              destroy() {
                destroyed++;
              },
              connection: {
                query(options: { sql: string }) {
                  calls.push(options.sql);
                  const query = new EventEmitter();
                  queueMicrotask(() => {
                    if (fail) {
                      query.emit('error', new Error('sensitive driver details'));
                      return;
                    }
                    if (sql.startsWith('SELECT')) {
                      query.emit('fields', [{ name: 'value' }]);
                      for (let i = 0; i < 101; i++) query.emit('result', [i], 0);
                    } else query.emit('result', { affectedRows: 5000 });
                    query.emit('end');
                  });
                  return query;
                },
              },
            };
          },
        } as never;
      },
    },
  });
  const [client, server] = InMemoryTransport.createLinkedPair();
  try {
    await app.server.connect(server);
    await client.start();
    const send = async (id: number, method: string, params: unknown) =>
      new Promise<unknown>((resolve, reject) => {
        client.onmessage = (message) => {
          if ('method' in message && message.method === 'elicitation/create' && 'id' in message) {
            prompts.push(message.params);
            void client
              .send({
                jsonrpc: '2.0',
                id: message.id,
                result: ['accept', 'false', 'remember', 'unchecked'].includes(action)
                  ? {
                      action: 'accept',
                      content: {
                        approve: ['accept', 'remember'].includes(action),
                        ...(['remember', 'unchecked'].includes(action) ? { remember: true } : {}),
                      },
                    }
                  : { action },
              })
              .catch(reject);
          } else if ('id' in message && message.id === id) resolve(message);
        };
        void client.send({ jsonrpc: '2.0', id, method, params } as never).catch(reject);
      });
    await send(1, 'initialize', {
      protocolVersion: LATEST_PROTOCOL_VERSION,
      capabilities: action === 'unsupported' ? {} : { elicitation: { form: {} } },
      clientInfo: { name: 'test', version: '1' },
    });
    await client.send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} } as never);
    let result: unknown;
    for (const [index, meta] of contexts.entries()) {
      result = await send(index + 2, 'tools/call', { name: 'execute_sql', arguments: { sql: index === 0 ? sql : 'SELECT 1' }, _meta: meta });
    }
    return { calls, prompts, destroyed, response: JSON.stringify(result) };
  } finally {
    await app.close();
  }
}

const windowMeta = { sessionId: 'session', threadId: 'thread', windowId: 'window' };

test('defaults to one prompt per call and remembers consent only for the same active window', async () => {
  const contexts = [windowMeta, { ...windowMeta, callId: 'other' }];
  const once = await run('CREATE TABLE demo (id INT)', 'accept', false, contexts);
  assert.equal(once.prompts.length, 2);
  assert.match(JSON.stringify(once.prompts[0]), /"remember":\{[^}]*"default":false/u);
  const remembered = await run('CREATE TABLE demo (id INT)', 'remember', false, contexts);
  assert.equal(remembered.prompts.length, 1);
  assert.deepEqual(remembered.calls, ['CREATE TABLE demo (id INT)', 'SELECT 1']);
  const unchecked = await run('DELETE FROM demo', 'unchecked', false, contexts);
  assert.equal(unchecked.prompts.length, 2);
  assert.deepEqual(unchecked.calls, []);
});

test('asks again after window, thread or session change and never trusts missing window identity', async () => {
  for (const key of Object.keys(windowMeta)) {
    const changed = { ...windowMeta, [key]: 'new' };
    const result = await run('SELECT 1', 'remember', false, [windowMeta, changed, windowMeta]);
    assert.equal(result.prompts.length, 3);
  }
  const missing = await run('SELECT 1', 'remember', false, [{}, {}, { ...windowMeta, windowId: ' ' }]);
  assert.equal(missing.prompts.length, 3);
  assert.doesNotMatch(JSON.stringify(missing.prompts), /"remember"/u);
});

test('executes unfiltered writes verbatim after one approval and discards session state', async () => {
  for (const sql of ["UPDATE demo SET label = 'a;b'", 'DELETE FROM demo']) {
    const result = await run(sql, 'accept');
    assert.equal(result.prompts.length, 1);
    assert.match(JSON.stringify(result.prompts), /demo/u);
    assert.deepEqual(result.calls, [sql]);
    assert.equal(result.destroyed, 1);
    assert.match(result.response, /"affectedRows":5000/u);
  }
});

test('does not execute on refusal, cancellation, unchecked approval, invalid input or missing capability', async () => {
  for (const action of ['decline', 'cancel', 'false', 'unsupported']) {
    const result = await run('DELETE FROM demo', action);
    assert.deepEqual(result.calls, []);
    assert.equal(result.prompts.length, action === 'unsupported' ? 0 : 1);
  }
  assert.equal((await run('  ', 'accept')).prompts.length, 0);
});

test('bounds output and sanitizes uncertain outcomes without retrying', async () => {
  const read = await run('SELECT value FROM demo', 'accept');
  assert.match(read.response, /"truncated":true/u);
  assert.doesNotMatch(read.response, /\[100\]/u);
  const failed = await run('DROP TABLE demo', 'accept', true);
  assert.equal(failed.destroyed, 1);
  assert.equal(failed.calls.length, 1);
  assert.match(failed.response, /MYSQL_SQL_OUTCOME_UNKNOWN/u);
  assert.doesNotMatch(failed.response, /sensitive|DROP TABLE/u);
});

test('rejects forged, changed and replayed approvals', () => {
  const server = {} as McpServer;
  const ask = (sql: string, state?: string) =>
    requestWriteApproval(
      server,
      {
        mcpReq: { requestState: () => state, inputResponses: state ? { approval: { action: 'accept', content: { approve: true } } } : undefined },
      } as unknown as ServerContext,
      'execute_sql',
      { sql },
    );
  const first = ask('original');
  assert.ok(first && 'requestState' in first && typeof first.requestState === 'string');
  assert.ok(ask('changed', first.requestState));
  assert.ok(ask('original', first.requestState));
  assert.ok(ask('original', 'forged'));
  const second = ask('original');
  assert.ok(second && 'requestState' in second && typeof second.requestState === 'string');
  assert.equal(ask('original', second.requestState), undefined);
  assert.ok(ask('original', second.requestState));
});

test('window consent spans tools but cannot cross servers, survive disconnect or authorize stale responses', async () => {
  const app = createMcpApplication({ environment: validEnvironment(), driver: { createPool: () => ({ async end() {} }) as never } });
  const other = {} as McpServer;
  const ask = (server: McpServer, name: string, state?: string, meta = windowMeta) =>
    requestWriteApproval(
      server,
      {
        mcpReq: {
          _meta: meta,
          requestState: () => state,
          inputResponses: state ? { approval: { action: 'accept', content: { approve: true, remember: true } } } : undefined,
        },
      } as unknown as ServerContext,
      name,
      {},
    );
  try {
    const server = app.server;
    const stale = ask(server, 'execute_sql');
    assert.ok(stale && 'requestState' in stale && typeof stale.requestState === 'string');
    const rejected = ask(server, 'execute_sql', stale.requestState, { ...windowMeta, windowId: 'another' });
    assert.ok(rejected && 'isError' in rejected && rejected.isError);
    const prompt = ask(server, 'execute_sql');
    assert.ok(prompt && 'requestState' in prompt && typeof prompt.requestState === 'string');
    assert.equal(ask(server, 'execute_sql', prompt.requestState), undefined);
    assert.ok(ask(server, 'execute_sql', prompt.requestState));
    assert.equal(ask(server, 'create_table'), undefined);
    assert.ok(ask(other, 'create_table'));
    server.server.onclose?.();
    assert.ok(ask(server, 'create_table'));
  } finally {
    await app.close();
  }
});
