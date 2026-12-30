import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { InMemoryTransport, LATEST_PROTOCOL_VERSION, type McpServer, type ServerContext } from '@modelcontextprotocol/server';

import { createMcpApplication } from '../../src/server.js';
import { requestWriteApproval } from '../../src/write-approval.js';

import { validEnvironment } from './fixtures.js';

const meta = { sessionId: 'session-secret', threadId: 'thread-secret', windowId: 'window-secret' };
const target = { schema: 'demo', table: 'items' };
const drop = { ...target, constraint: 'quantity_floor', reason: 'reason-secret' };
const add = { ...drop, predicate: { column: 'qty', operator: 'gte', value: 0 } };
const addName = 'alter_table_add_check_constraint';
const dropName = 'alter_table_drop_check_constraint';

async function setup(t: TestContext, failVerification = false) {
  const prompts: unknown[] = [];
  const audit: string[] = [];
  const statements: string[] = [];
  const queries: string[] = [];
  let exists = false;
  let dataType = 'int';
  let approval: Record<string, boolean> = { approve: true };
  const app = createMcpApplication({
    environment: validEnvironment(),
    ddlAuditWriter: (line) => audit.push(line),
    driver: {
      createPool() {
        return {
          async query({ sql }: { sql: string }) {
            queries.push(sql);
            if (sql.includes('TABLE_CONSTRAINTS'))
              return [
                [{ tableName: 'items', constraintName: exists ? 'quantity_floor' : null, enforced: exists ? 'YES' : null, expression: 'secret' }],
                [],
              ];
            if (sql.includes('information_schema.COLUMNS')) return [[{ dataType, extra: '' }], []];
            throw new Error('unexpected query');
          },
          async execute({ sql }: { sql: string }) {
            statements.push(sql);
            if (!failVerification) exists = sql.includes('ADD CONSTRAINT');
            return [{ affectedRows: 0, warningStatus: 0 }, []];
          },
          async end() {},
        } as never;
      },
    },
  });
  t.after(() => app.close());
  const [client, server] = InMemoryTransport.createLinkedPair();
  await app.server.connect(server);
  await client.start();
  let id = 0;
  const send = (method: string, params: object) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const requestId = ++id;
      client.onmessage = (message) => {
        if ('method' in message && message.method === 'elicitation/create' && 'id' in message) {
          prompts.push(message.params);
          void client.send({ jsonrpc: '2.0', id: message.id, result: { action: 'accept', content: approval } }).catch(reject);
        } else if ('id' in message && message.id === requestId)
          resolve('result' in message ? (message.result as Record<string, unknown>) : { isError: true });
      };
      void client.send({ jsonrpc: '2.0', id: requestId, method, params } as never).catch(reject);
    });
  await send('initialize', {
    protocolVersion: LATEST_PROTOCOL_VERSION,
    capabilities: { elicitation: { form: {} } },
    clientInfo: { name: 'unit', version: '1' },
  });
  await client.send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
  return {
    prompts,
    statements,
    queries,
    audit,
    server: app.server,
    setType: (type: string) => {
      dataType = type;
    },
    answer: (a: Record<string, boolean>) => {
      approval = a;
    },
    call: (name: string, args: object = {}, metadata: object = meta) => send('tools/call', { name, arguments: args, _meta: metadata }),
  };
}

test('CHECK lifecycle requires approval and verifies metadata without returning expressions', async (t) => {
  const h = await setup(t);
  assert.deepEqual((await h.call('inspect_check_constraints', target)).structuredContent, { items: [], hasMore: false });
  const created = await h.call(addName, add);
  assert.equal(created.isError, undefined, JSON.stringify(created));
  assert.deepEqual((await h.call('inspect_check_constraints', target)).structuredContent, {
    items: [{ name: 'quantity_floor', enforced: true }],
    hasMore: false,
  });
  assert.equal((await h.call(dropName, drop)).isError, undefined);
  assert.equal(h.prompts.length, 2);
  assert.deepEqual(h.statements, [
    'ALTER TABLE `demo`.`items` ADD CONSTRAINT `quantity_floor` CHECK (`qty` >= 0) ENFORCED',
    'ALTER TABLE `demo`.`items` DROP CHECK `quantity_floor`',
  ]);
  assert.equal(h.audit.length, 4);
  assert.deepEqual(
    h.audit.map((line) => JSON.parse(line).operation),
    [addName, addName, dropName, dropName],
  );
  assert.doesNotMatch(JSON.stringify(h.audit), /secret|predicate|ALTER TABLE/u);
});

test('declined, malformed, missing and incompatible CHECK requests cannot mutate', async (t) => {
  const h = await setup(t);
  h.answer({ approve: false, remember: true });
  assert.equal((await h.call(addName, add)).isError, true);
  assert.equal(h.queries.length, 0);
  h.answer({ approve: true });
  assert.equal((await h.call(dropName, { ...drop, constraint: 'bad`name' })).isError, true);
  assert.equal((await h.call(addName, { ...add, sql: 'untrusted' })).isError, true);
  assert.equal(h.prompts.length, 1);
  assert.equal((await h.call(dropName, drop)).isError, true);
  h.setType('varchar');
  assert.equal((await h.call(addName, add)).isError, true);
  assert.equal(h.statements.length, 0);
});

test('failed CHECK verification returns an uncertain result without retry', async (t) => {
  const h = await setup(t, true);
  const response = await h.call(addName, add);
  assert.equal(response.isError, true);
  assert.equal((response.structuredContent as { code: string }).code, 'MYSQL_DDL_OUTCOME_UNKNOWN');
  assert.equal(JSON.parse(h.audit[1]).retryAdvice, 'VERIFY_STATE_BEFORE_RETRYING');
  assert.equal(h.statements.length, 1);
});

test('status and revocation operate on the active window without SQL or sensitive context details', async (t) => {
  const h = await setup(t);
  h.answer({ approve: true, rememberGroup: true });
  await h.call(addName, add);
  const status = await h.call('get_approval_status');
  assert.deepEqual(status.structuredContent, { contextIdentified: true, rememberedScopes: ['ddl'] });
  assert.doesNotMatch(JSON.stringify(status), /secret/u);
  await h.call(dropName, drop);
  assert.equal(h.prompts.length, 1);
  const count = h.queries.length;
  assert.deepEqual((await h.call('revoke_approval')).structuredContent, { contextIdentified: true, rememberedScopes: [] });
  assert.equal(h.queries.length, count);
  await h.call(addName, add);
  assert.equal(h.prompts.length, 2);
  assert.deepEqual((await h.call('get_approval_status', {}, {})).structuredContent, { contextIdentified: false, rememberedScopes: [] });
  assert.deepEqual((await h.call('get_approval_status')).structuredContent, { contextIdentified: true, rememberedScopes: [] });
});

function ask(server: McpServer, name: string, answer?: Record<string, boolean>, state?: string) {
  return requestWriteApproval(
    server,
    {
      mcpReq: { _meta: meta, requestState: () => state, inputResponses: answer ? { approval: { action: 'accept', content: answer } } : undefined },
    } as unknown as ServerContext,
    name,
    {},
  );
}
function prompt(server: McpServer, name: string) {
  const response = ask(server, name);
  assert(response && 'requestState' in response && typeof response.requestState === 'string');
  return response.requestState;
}
test('remembered scopes never implicitly authorize unrelated groups, SQL or UPSERT from insert-only', () => {
  for (const [tool, same, other, choice] of [
    ['insert_rows', 'insert_rows', 'upsert_rows', 'rememberInsert'],
    ['insert_rows', 'upsert_rows', 'execute_sql', 'rememberGroup'],
    ['update_rows', 'delete_rows', 'drop_table', 'rememberGroup'],
    [addName, 'truncate_table', 'set_binary_log_trust', 'rememberGroup'],
    ['create_migration_principal', 'grant_migration_privileges', addName, 'rememberGroup'],
    ['execute_sql', 'execute_sql', 'update_rows', 'rememberGroup'],
  ]) {
    const server = {} as McpServer;
    assert.equal(ask(server, tool, { approve: true, [choice]: true }, prompt(server, tool)), undefined);
    assert.equal(ask(server, same), undefined);
    prompt(server, other);
  }
});
test('conflicting choices and stale forms after revocation fail closed', async (t) => {
  const h = await setup(t);
  const state = prompt(h.server, 'insert_rows');
  await h.call('revoke_approval');
  for (const response of [
    ask(h.server, 'insert_rows', { approve: true, remember: true }, state),
    ask(h.server, 'insert_rows', { approve: true, remember: true, rememberGroup: true }, prompt(h.server, 'insert_rows')),
    ask(h.server, 'execute_sql', { approve: true, rememberInsert: true }, prompt(h.server, 'execute_sql')),
  ]) {
    assert(response && 'isError' in response && response.isError);
  }
  prompt(h.server, 'execute_sql');
});
