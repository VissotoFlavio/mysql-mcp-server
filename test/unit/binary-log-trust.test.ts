import assert from 'node:assert/strict';
import test from 'node:test';

import { InMemoryTransport, LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/server';

import { buildSetBinaryLogTrustStatement } from '../../src/db/binary-log-trust-builder.js';
import { binaryLogTrustTransitionTarget } from '../../src/db/binary-log-trust-metadata.js';
import { createMigrationAdministrationConfirmation } from '../../src/migration-administration.js';
import { createMcpApplication } from '../../src/server.js';
import {
  SetBinaryLogTrustInputValidationError,
  normalizeSetBinaryLogTrustInput,
  type SetBinaryLogTrustInput,
} from '../../src/tools/binary-log-trust-input.js';
import { approveWrite } from '../approve-write.js';

import { validEnvironment } from './fixtures.js';

interface Response {
  readonly result?: Record<string, unknown>;
}

interface ConnectedApplicationOptions {
  readonly binaryLogValues?: Readonly<{ binaryLoggingEnabled: unknown; trustFunctionCreatorsEnabled: unknown }>;
  readonly enabled?: boolean;
  readonly initialEnabled?: boolean;
  readonly ignoreSet?: boolean;
  readonly execute?: () => Promise<unknown> | unknown;
}

function input(overrides: Partial<SetBinaryLogTrustInput> = {}): SetBinaryLogTrustInput {
  const normalized = normalizeSetBinaryLogTrustInput({ expectedEnabled: false, enabled: true, confirmation: 'placeholder', ...overrides });
  return Object.freeze({
    ...normalized,
    confirmation: createMigrationAdministrationConfirmation('set_binary_log_trust', binaryLogTrustTransitionTarget(normalized)),
  });
}

async function connectedApplication(options: ConnectedApplicationOptions = {}) {
  const auditLines: string[] = [];
  let trustEnabled = options.initialEnabled ?? false;
  let executeCalls = 0;
  let executeOptions: unknown;
  const application = createMcpApplication({
    environment: validEnvironment({ MYSQL_MIGRATION_ADMIN_BINARY_LOG_TRUST_ENABLED: options.enabled === false ? 'false' : 'true' }),
    migrationAdministrationAuditWriter: (line) => auditLines.push(line),
    driver: {
      createPool: () =>
        ({
          async query(query: { sql: string }) {
            if (query.sql === 'SELECT CURRENT_USER() AS effectivePrincipal') return [[{ effectivePrincipal: 'migration_admin@localhost' }], []];
            if (
              query.sql ===
              'SELECT @@GLOBAL.log_bin AS binaryLoggingEnabled, @@GLOBAL.log_bin_trust_function_creators AS trustFunctionCreatorsEnabled'
            )
              return [
                [
                  options.binaryLogValues ?? {
                    binaryLoggingEnabled: 1,
                    trustFunctionCreatorsEnabled: trustEnabled ? 1 : 0,
                  },
                ],
                [],
              ];
            if (query.sql === 'SET GLOBAL log_bin_trust_function_creators = 0' || query.sql === 'SET GLOBAL log_bin_trust_function_creators = 1') {
              executeCalls += 1;
              executeOptions = query;
              if (options.execute !== undefined) return (await options.execute()) as never;
              if (!options.ignoreSet) trustEnabled = query.sql.endsWith('= 1');
              return [{ affectedRows: 0, warningStatus: 0 }, []];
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
    clientInfo: { name: 'binary-log-trust-test', version: '1' },
  });
  await client.send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} } as never);
  return {
    application,
    request,
    auditLines,
    get executeCalls() {
      return executeCalls;
    },
    get executeOptions() {
      return executeOptions;
    },
  };
}

test('accepts only an expected-to-explicit boolean transition and builds the one canonical SET GLOBAL statement', () => {
  assert.equal(buildSetBinaryLogTrustStatement(input()).sql, 'SET GLOBAL log_bin_trust_function_creators = 1');
  assert.equal(
    buildSetBinaryLogTrustStatement(input({ expectedEnabled: true, enabled: false })).sql,
    'SET GLOBAL log_bin_trust_function_creators = 0',
  );
  assert.throws(
    () => normalizeSetBinaryLogTrustInput({ expectedEnabled: false, enabled: true, confirmation: 'x', variable: 'max_connections' }),
    SetBinaryLogTrustInputValidationError,
  );
  assert.throws(
    () => normalizeSetBinaryLogTrustInput({ expectedEnabled: 'false', enabled: true, confirmation: 'x' }),
    SetBinaryLogTrustInputValidationError,
  );
});

test('inspects only the safe prerequisite booleans', async () => {
  const context = await connectedApplication({ initialEnabled: true });
  try {
    const response = await context.request('tools/call', { name: 'inspect_binary_log_trust', arguments: {} });
    assert.equal(response.result?.isError, undefined);
    assert.deepEqual(response.result?.structuredContent, { binaryLoggingEnabled: true, trustFunctionCreatorsEnabled: true });
    assert.equal(context.executeCalls, 0);
  } finally {
    await context.application.close();
  }
});

test('normalizes only the known MySQL boolean representations', async () => {
  const accepted = [
    {
      input: { binaryLoggingEnabled: true, trustFunctionCreatorsEnabled: false },
      expected: { binaryLoggingEnabled: true, trustFunctionCreatorsEnabled: false },
    },
    {
      input: { binaryLoggingEnabled: 1, trustFunctionCreatorsEnabled: 0 },
      expected: { binaryLoggingEnabled: true, trustFunctionCreatorsEnabled: false },
    },
    {
      input: { binaryLoggingEnabled: '1', trustFunctionCreatorsEnabled: '0' },
      expected: { binaryLoggingEnabled: true, trustFunctionCreatorsEnabled: false },
    },
    {
      input: { binaryLoggingEnabled: 'ON', trustFunctionCreatorsEnabled: 'OFF' },
      expected: { binaryLoggingEnabled: true, trustFunctionCreatorsEnabled: false },
    },
  ];

  for (const { input: binaryLogValues, expected } of accepted) {
    const context = await connectedApplication({ binaryLogValues });
    try {
      const response = await context.request('tools/call', { name: 'inspect_binary_log_trust', arguments: {} });
      assert.equal(response.result?.isError, undefined);
      assert.deepEqual(response.result?.structuredContent, expected);
    } finally {
      await context.application.close();
    }
  }

  for (const binaryLogValues of [
    { binaryLoggingEnabled: 'enabled', trustFunctionCreatorsEnabled: 'OFF' },
    { binaryLoggingEnabled: 'ON', trustFunctionCreatorsEnabled: 'disabled' },
  ]) {
    const context = await connectedApplication({ binaryLogValues });
    try {
      const response = await context.request('tools/call', { name: 'inspect_binary_log_trust', arguments: {} });
      assert.equal(response.result?.isError, true);
      assert.equal((response.result?.structuredContent as Record<string, unknown>).code, 'MYSQL_MIGRATION_ADMIN_FAILED');
    } finally {
      await context.application.close();
    }
  }
});

test('transitions only after expected-state preflight, verifies the effective value, and supports explicit restoration', async () => {
  const context = await connectedApplication();
  try {
    const enabled = await context.request('tools/call', { name: 'set_binary_log_trust', arguments: { expectedEnabled: false, enabled: true } });
    assert.equal(enabled.result?.isError, undefined);
    assert.deepEqual(context.executeOptions, { sql: 'SET GLOBAL log_bin_trust_function_creators = 1', timeout: 30_000 });
    assert.deepEqual((enabled.result?.structuredContent as Record<string, unknown>).previousEnabled, false);
    assert.deepEqual((enabled.result?.structuredContent as Record<string, unknown>).enabled, true);
    assert.equal(context.auditLines.length, 2);
    assert.doesNotMatch(context.auditLines.join('\n'), /SET GLOBAL|migration_admin@localhost/);

    const mismatch = await context.request('tools/call', { name: 'set_binary_log_trust', arguments: input() });
    assert.equal(mismatch.result?.isError, true);
    assert.equal((mismatch.result?.structuredContent as Record<string, unknown>).code, 'MYSQL_MIGRATION_ADMIN_CONFLICT');
    assert.equal(context.executeCalls, 1);

    const restored = await context.request('tools/call', {
      name: 'set_binary_log_trust',
      arguments: input({ expectedEnabled: true, enabled: false }),
    });
    assert.equal(restored.result?.isError, undefined);
    assert.deepEqual(context.executeOptions, { sql: 'SET GLOBAL log_bin_trust_function_creators = 0', timeout: 30_000 });
  } finally {
    await context.application.close();
  }
});

test('returns an unknown outcome without retry when post-mutation state cannot be verified', async () => {
  const context = await connectedApplication({ ignoreSet: true });
  try {
    const response = await context.request('tools/call', { name: 'set_binary_log_trust', arguments: input() });
    assert.equal(response.result?.isError, true);
    assert.equal((response.result?.structuredContent as Record<string, unknown>).code, 'MYSQL_MIGRATION_ADMIN_OUTCOME_UNKNOWN');
    assert.equal((response.result?.structuredContent as Record<string, unknown>).retryAdvice, 'VERIFY_STATE_BEFORE_RETRYING');
    assert.equal(context.executeCalls, 1);
  } finally {
    await context.application.close();
  }
});
