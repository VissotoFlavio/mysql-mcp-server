import assert from 'node:assert/strict';
import test from 'node:test';

import { InMemoryTransport, LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/server';

import { binaryLogTrustTransitionTarget } from '../../src/db/binary-log-trust-metadata.js';
import { createMigrationAdministrationConfirmation } from '../../src/migration-administration.js';
import { createMcpApplication } from '../../src/server.js';
import { approveWrite } from '../approve-write.js';

const confirmationRequired = 'isolated-binary-log-trust-transition-restore';
const enabled =
  process.env.MYSQL_INTEGRATION_TEST === 'true' &&
  process.env.MYSQL_MIGRATION_ADMIN_BINARY_LOG_TRUST_INTEGRATION_TEST === 'true' &&
  process.env.MYSQL_MIGRATION_ADMIN_BINARY_LOG_TRUST_INTEGRATION_CONFIRM === confirmationRequired &&
  process.env.MYSQL_MIGRATION_ADMIN_BINARY_LOG_TRUST_ENABLED === 'true';

interface JsonRpcResponse {
  readonly result?: Record<string, unknown>;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function inspection(response: JsonRpcResponse): Readonly<{ binaryLoggingEnabled: boolean; trustFunctionCreatorsEnabled: boolean }> {
  const value = response.result?.structuredContent;
  if (
    response.result?.isError === true ||
    !record(value) ||
    Object.keys(value).length !== 2 ||
    typeof value.binaryLoggingEnabled !== 'boolean' ||
    typeof value.trustFunctionCreatorsEnabled !== 'boolean'
  )
    throw new Error('The binary-log prerequisite inspection did not return the safe boolean contract.');
  return Object.freeze({
    binaryLoggingEnabled: value.binaryLoggingEnabled,
    trustFunctionCreatorsEnabled: value.trustFunctionCreatorsEnabled,
  });
}

function setArguments(expectedEnabled: boolean, enabled: boolean) {
  const input = { expectedEnabled, enabled, confirmation: 'placeholder' };
  return Object.freeze({
    ...input,
    confirmation: createMigrationAdministrationConfirmation('set_binary_log_trust', binaryLogTrustTransitionTarget(input)),
  });
}

test(
  'inspects, transitions, mismatch-checks, and restores the exact binary-log trust prerequisite only on an authorized disposable server',
  { skip: !enabled },
  async () => {
    const application = createMcpApplication();
    const [client, server] = InMemoryTransport.createLinkedPair();
    const pending = new Map<number, (response: JsonRpcResponse) => void>();
    let requestId = 0;
    let connected = false;
    let originalEnabled: boolean | undefined;
    let restoreRequired = false;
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
        clientInfo: { name: 'binary-log-trust-integration', version: '1' },
      });
      await client.send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} } as never);
      connected = true;
      const listed = (await request('tools/list', {})).result?.tools as readonly { name: string }[];
      assert.ok(listed.some(({ name }) => name === 'inspect_binary_log_trust'));
      assert.ok(listed.some(({ name }) => name === 'set_binary_log_trust'));

      const initial = inspection(await request('tools/call', { name: 'inspect_binary_log_trust', arguments: {} }));
      originalEnabled = initial.trustFunctionCreatorsEnabled;
      const transitionedEnabled = !originalEnabled;
      const transition = await request('tools/call', {
        name: 'set_binary_log_trust',
        arguments: setArguments(originalEnabled, transitionedEnabled),
      });
      assert.equal(transition.result?.isError, undefined);
      assert.equal((transition.result?.structuredContent as Record<string, unknown>).previousEnabled, originalEnabled);
      assert.equal((transition.result?.structuredContent as Record<string, unknown>).enabled, transitionedEnabled);
      restoreRequired = true;

      const mismatch = await request('tools/call', {
        name: 'set_binary_log_trust',
        arguments: setArguments(originalEnabled, originalEnabled),
      });
      assert.equal(mismatch.result?.isError, true);
      assert.equal((mismatch.result?.structuredContent as Record<string, unknown>).code, 'MYSQL_MIGRATION_ADMIN_CONFLICT');

      const restore = await request('tools/call', {
        name: 'set_binary_log_trust',
        arguments: setArguments(transitionedEnabled, originalEnabled),
      });
      assert.equal(restore.result?.isError, undefined);
      restoreRequired = false;
      assert.equal(
        inspection(await request('tools/call', { name: 'inspect_binary_log_trust', arguments: {} })).trustFunctionCreatorsEnabled,
        originalEnabled,
      );
    } finally {
      try {
        if (connected && restoreRequired && originalEnabled !== undefined) {
          const restored = await request('tools/call', {
            name: 'set_binary_log_trust',
            arguments: setArguments(!originalEnabled, originalEnabled),
          });
          assert.equal(restored.result?.isError, undefined, 'the exact original global value must be restored during cleanup');
        }
      } finally {
        await application.close();
      }
    }
  },
);
