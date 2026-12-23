import assert from 'node:assert/strict';
import test from 'node:test';

import { InMemoryTransport, LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/server';

import { buildCreateAppendOnlyTriggerStatement } from '../../src/db/migration-trigger-builder.js';
import { migrationTriggerTarget } from '../../src/db/migration-trigger-metadata.js';
import { createMigrationAdministrationConfirmation } from '../../src/migration-administration.js';
import { createMcpApplication } from '../../src/server.js';
import {
  CreateAppendOnlyTriggerInputValidationError,
  normalizeCreateAppendOnlyTriggerInput,
  type CreateAppendOnlyTriggerInput,
} from '../../src/tools/create-append-only-trigger-input.js';
import { approveWrite } from '../approve-write.js';

import { validEnvironment } from './fixtures.js';

interface Response {
  readonly result?: Record<string, unknown>;
}

interface ConnectedApplicationOptions {
  readonly sourceTableRows?: unknown;
  readonly destinationTableRows?: unknown;
  readonly triggerRows?: unknown;
  readonly sourceColumnRows?: unknown;
  readonly destinationColumnRows?: unknown;
  readonly execute?: () => Promise<unknown> | unknown;
}

const source = { schema: 'application', table: 'orders' };
const destination = { schema: 'audit', table: 'order_events' };

function input(overrides: Partial<CreateAppendOnlyTriggerInput> = {}): CreateAppendOnlyTriggerInput {
  const candidate = {
    trigger: 'orders_append_event',
    timing: 'AFTER' as const,
    event: 'UPDATE' as const,
    source,
    destination,
    mappings: [
      { destinationColumn: 'order_id', sourceRow: 'OLD' as const, sourceColumn: 'id' },
      { destinationColumn: 'status', sourceRow: 'NEW' as const, sourceColumn: 'status' },
    ],
    confirmation: 'placeholder',
    ...overrides,
  };
  const normalized = normalizeCreateAppendOnlyTriggerInput(candidate);
  return Object.freeze({
    ...normalized,
    confirmation: createMigrationAdministrationConfirmation('create_append_only_trigger', migrationTriggerTarget(normalized)),
  });
}

function environment() {
  return validEnvironment({ MYSQL_MIGRATION_ADMIN_CREATE_APPEND_ONLY_TRIGGER_ENABLED: 'true' });
}

async function connectedApplication(options: ConnectedApplicationOptions = {}) {
  const auditLines: string[] = [];
  let executeOptions: unknown;
  let executeCalls = 0;
  const application = createMcpApplication({
    environment: environment(),
    migrationAdministrationAuditWriter: (line) => auditLines.push(line),
    driver: {
      createPool: () =>
        ({
          async query(query: { sql: string }, values?: unknown) {
            if (query.sql.startsWith('CREATE TRIGGER ')) {
              executeCalls += 1;
              executeOptions = query;
              return options.execute === undefined ? [{ affectedRows: 0, warningStatus: 0 }, []] : await options.execute();
            }
            if (query.sql === 'SELECT CURRENT_USER() AS effectivePrincipal') return [[{ effectivePrincipal: 'migration_admin@localhost' }], []];
            if (query.sql.includes('FROM information_schema.TABLES')) {
              assert(Array.isArray(values));
              const [schema, table] = values;
              if (schema === source.schema && table === source.table)
                return [options.sourceTableRows ?? [{ schemaName: source.schema, tableName: source.table }], []];
              if (schema === destination.schema && table === destination.table)
                return [options.destinationTableRows ?? [{ schemaName: destination.schema, tableName: destination.table }], []];
              assert.fail('unexpected table preflight target');
            }
            if (query.sql.includes('FROM information_schema.TRIGGERS')) {
              assert.deepEqual(values, [source.schema, 'orders_append_event']);
              return [options.triggerRows ?? [], []];
            }
            if (query.sql.includes('FROM information_schema.COLUMNS')) {
              assert(Array.isArray(values));
              const [schema, table, ...columns] = values;
              if (schema === source.schema && table === source.table)
                return [
                  options.sourceColumnRows ?? columns.map((column) => ({ schemaName: source.schema, tableName: source.table, columnName: column })),
                  [],
                ];
              if (schema === destination.schema && table === destination.table)
                return [
                  options.destinationColumnRows ??
                    columns.map((column) => ({ schemaName: destination.schema, tableName: destination.table, columnName: column })),
                  [],
                ];
              assert.fail('unexpected column preflight target');
            }
            assert.fail(`unexpected query ${query.sql}`);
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
    clientInfo: { name: 'trigger-test', version: '1' },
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

test('accepts all MySQL trigger timing and event combinations with valid OLD and NEW references', () => {
  for (const timing of ['BEFORE', 'AFTER'] as const) {
    for (const [event, sourceRow] of [
      ['INSERT', 'NEW'],
      ['UPDATE', 'OLD'],
      ['DELETE', 'OLD'],
    ] as const) {
      const normalized = normalizeCreateAppendOnlyTriggerInput(
        input({
          timing,
          event,
          mappings: [{ destinationColumn: 'order_id', sourceRow, sourceColumn: 'id' }],
        }),
      );
      assert.equal(normalized.timing, timing);
      assert.equal(normalized.event, event);
      assert.equal(normalized.mappings[0]?.sourceRow, sourceRow);
    }
  }
  assert.throws(
    () =>
      normalizeCreateAppendOnlyTriggerInput(
        input({ event: 'INSERT', mappings: [{ destinationColumn: 'order_id', sourceRow: 'OLD', sourceColumn: 'id' }] }),
      ),
    CreateAppendOnlyTriggerInputValidationError,
  );
  assert.throws(
    () =>
      normalizeCreateAppendOnlyTriggerInput(
        input({ event: 'DELETE', mappings: [{ destinationColumn: 'order_id', sourceRow: 'NEW', sourceColumn: 'id' }] }),
      ),
    CreateAppendOnlyTriggerInputValidationError,
  );
});

test('builds a canonical declarative trigger without accepting a trigger body', () => {
  assert.equal(
    buildCreateAppendOnlyTriggerStatement(input()).sql,
    'CREATE TRIGGER `application`.`orders_append_event` AFTER UPDATE ON `application`.`orders` FOR EACH ROW INSERT INTO `audit`.`order_events` (`order_id`, `status`) VALUES (OLD.`id`, NEW.`status`)',
  );
});

test('creates one preflighted trigger with redacted audit data', async () => {
  const context = await connectedApplication();
  try {
    const requestInput = input();
    const response = await context.request('tools/call', { name: 'create_append_only_trigger', arguments: requestInput });
    assert.equal(response.result?.isError, undefined);
    assert.deepEqual(context.executeOptions, {
      sql: buildCreateAppendOnlyTriggerStatement(requestInput).sql,
      timeout: 30_000,
    });
    assert.equal((response.result?.structuredContent as Record<string, unknown>).event, 'UPDATE');
    assert.equal((response.result?.structuredContent as Record<string, unknown>).timing, 'AFTER');
    assert.equal(context.auditLines.length, 2);
    assert.doesNotMatch(context.auditLines.join('\n'), /CREATE TRIGGER|migration_admin@localhost|application|orders|audit|order_events|status/);
  } finally {
    await context.application.close();
  }
});

test('rejects missing metadata before the CREATE TRIGGER driver path', async () => {
  const absentSource = await connectedApplication({ sourceTableRows: [] });
  try {
    const response = await absentSource.request('tools/call', { name: 'create_append_only_trigger', arguments: input() });
    assert.equal(response.result?.isError, true);
    assert.equal((response.result?.structuredContent as Record<string, unknown>).code, 'MYSQL_MIGRATION_ADMIN_CONFLICT');
    assert.equal(absentSource.executeCalls, 0);
  } finally {
    await absentSource.application.close();
  }

  const existingTrigger = await connectedApplication({ triggerRows: [{ schemaName: source.schema, triggerName: 'orders_append_event' }] });
  try {
    const response = await existingTrigger.request('tools/call', { name: 'create_append_only_trigger', arguments: input() });
    assert.equal(response.result?.isError, true);
    assert.equal((response.result?.structuredContent as Record<string, unknown>).code, 'MYSQL_MIGRATION_ADMIN_CONFLICT');
    assert.equal(existingTrigger.executeCalls, 0);
  } finally {
    await existingTrigger.application.close();
  }
});

test('returns safe driver outcomes without raw driver text or retry', async () => {
  const denied = await connectedApplication({
    execute: () => {
      throw Object.assign(new Error('permission denied for secret trigger definition'), { code: 'ER_ACCESS_DENIED_ERROR' });
    },
  });
  try {
    const response = await denied.request('tools/call', { name: 'create_append_only_trigger', arguments: input() });
    assert.equal(response.result?.isError, true);
    assert.equal((response.result?.structuredContent as Record<string, unknown>).code, 'MYSQL_MIGRATION_ADMIN_PERMISSION_DENIED');
    assert.doesNotMatch(JSON.stringify(response), /secret trigger definition/);
  } finally {
    await denied.application.close();
  }

  const unknown = await connectedApplication({
    execute: () => {
      throw Object.assign(new Error('socket timed out after secret trigger definition'), { code: 'ETIMEDOUT' });
    },
  });
  try {
    const response = await unknown.request('tools/call', { name: 'create_append_only_trigger', arguments: input() });
    assert.equal(response.result?.isError, true);
    assert.equal((response.result?.structuredContent as Record<string, unknown>).code, 'MYSQL_MIGRATION_ADMIN_OUTCOME_UNKNOWN');
    assert.equal((response.result?.structuredContent as Record<string, unknown>).retryAdvice, 'VERIFY_STATE_BEFORE_RETRYING');
    assert.equal(unknown.executeCalls, 1);
    assert.doesNotMatch(JSON.stringify(response), /secret trigger definition/);
  } finally {
    await unknown.application.close();
  }
});
