import assert from 'node:assert/strict';
import test from 'node:test';

import { InMemoryTransport, LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/server';

import { buildCreateMigrationPrincipalStatement } from '../../src/db/migration-principal-builder.js';
import { createMigrationAdministrationConfirmation } from '../../src/migration-administration.js';
import { createMcpApplication } from '../../src/server.js';
import {
  CreateMigrationPrincipalInputValidationError,
  normalizeCreateMigrationPrincipalInput,
} from '../../src/tools/create-migration-principal-input.js';
import { approveWrite } from '../approve-write.js';

import { validEnvironment } from './fixtures.js';

interface Response {
  readonly result?: Record<string, unknown>;
}

interface ConnectedApplicationOptions {
  readonly principalRows?: unknown;
  readonly execute?: () => Promise<unknown> | unknown;
}

const user = 'migration_executor';
const host = '%';
const credentialReference = 'migration_executor';
const password = 'synthetic-migration-password';
const confirmation = createMigrationAdministrationConfirmation('create_migration_principal', { kind: 'principal', principal: `${user}@${host}` });

function environment() {
  return validEnvironment({
    MYSQL_MIGRATION_ADMIN_CREATE_PRINCIPAL_ENABLED: 'true',
    MYSQL_MIGRATION_ADMIN_CREDENTIAL_REFERENCES: JSON.stringify({ [credentialReference]: { passwordEnv: 'MYSQL_MIGRATION_EXECUTOR_PASSWORD' } }),
    MYSQL_MIGRATION_EXECUTOR_PASSWORD: password,
  });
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
            if (query.sql === 'SELECT CURRENT_USER() AS effectivePrincipal') return [[{ effectivePrincipal: 'migration_admin@localhost' }], []];
            if (query.sql.includes('FROM mysql.user')) {
              assert.deepEqual(values, [user, host]);
              return [options.principalRows ?? [], []];
            }
            assert.fail(`unexpected query ${query.sql}`);
          },
          async getConnection() {
            return {
              async query(receivedOptions: { sql: string }) {
                if (receivedOptions.sql.startsWith('SELECT @@SESSION.sql_mode')) return [[{ sqlMode: '', characterSet: 'utf8mb4' }], []];
                executeCalls += 1;
                executeOptions = receivedOptions;
                return options.execute === undefined ? [{ affectedRows: 0, warningStatus: 0 }, []] : await options.execute();
              },
              release() {},
              destroy() {},
            };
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
    clientInfo: { name: 'principal-test', version: '1' },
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

function argumentsFor(overrides: Record<string, unknown> = {}) {
  return { user, host, credentialReference, confirmation, ...overrides };
}

test('accepts MySQL wildcard hosts while rejecting SQL-shaped account input', () => {
  assert.deepEqual(normalizeCreateMigrationPrincipalInput(argumentsFor()), argumentsFor());
  assert.throws(() => normalizeCreateMigrationPrincipalInput(argumentsFor({ host: '%; DROP USER x' })), CreateMigrationPrincipalInputValidationError);
  assert.throws(() => normalizeCreateMigrationPrincipalInput(argumentsFor({ user: "admin'" })), CreateMigrationPrincipalInputValidationError);
});

test('builds a canonical CREATE USER template and keeps the password separate', () => {
  const statement = buildCreateMigrationPrincipalStatement(argumentsFor(), password);
  assert.equal(statement.sql, "CREATE USER 'migration_executor'@'%' IDENTIFIED BY ?");
  assert.deepEqual(statement.values, [password]);
  assert.doesNotMatch(statement.sql, new RegExp(password));
});

test('creates one absent principal with a redacted audit lifecycle and no secret response', async () => {
  const context = await connectedApplication();
  try {
    const response = await context.request('tools/call', { name: 'create_migration_principal', arguments: argumentsFor() });
    assert.equal(response.result?.isError, undefined);
    assert.deepEqual(context.executeOptions, {
      sql: "CREATE USER 'migration_executor'@'%' IDENTIFIED BY '" + password + "'",
      timeout: 30_000,
    });
    assert.deepEqual((response.result?.structuredContent as Record<string, unknown>).target, { user, host });
    assert.doesNotMatch(JSON.stringify(response), new RegExp(`${password}|CREATE USER|migration_admin@localhost`));
    assert.equal(context.auditLines.length, 2);
    assert.doesNotMatch(context.auditLines.join('\n'), new RegExp(`${password}|migration_admin@localhost|migration_executor@%|CREATE USER`));
  } finally {
    await context.application.close();
  }
});

test('rejects an existing principal during fresh preflight without executing CREATE USER', async () => {
  const context = await connectedApplication({ principalRows: [{ user, host }] });
  try {
    const response = await context.request('tools/call', { name: 'create_migration_principal', arguments: argumentsFor() });
    assert.equal(response.result?.isError, true);
    assert.equal((response.result?.structuredContent as Record<string, unknown>).code, 'MYSQL_MIGRATION_ADMIN_CONFLICT');
    assert.equal(context.executeOptions, undefined);
    assert.equal(JSON.parse(context.auditLines[1]).code, 'MYSQL_MIGRATION_ADMIN_CONFLICT');
  } finally {
    await context.application.close();
  }
});

test('returns a sanitized permission outcome and rejects mismatched confirmation before database access', async () => {
  const denied = await connectedApplication({
    execute: () => {
      throw Object.assign(new Error('permission denied for secret principal password'), { code: 'ER_ACCESS_DENIED_ERROR' });
    },
  });
  try {
    const response = await denied.request('tools/call', { name: 'create_migration_principal', arguments: argumentsFor() });
    assert.equal(response.result?.isError, true);
    assert.equal((response.result?.structuredContent as Record<string, unknown>).code, 'MYSQL_MIGRATION_ADMIN_PERMISSION_DENIED');
    assert.doesNotMatch(JSON.stringify(response), /secret principal password|migration-password/iu);
  } finally {
    await denied.application.close();
  }

  const invalid = await connectedApplication();
  try {
    const response = await invalid.request('tools/call', {
      name: 'create_migration_principal',
      arguments: argumentsFor({ confirmation: 'incorrect' }),
    });
    assert.equal(response.result?.isError, true);
    assert.equal((response.result?.structuredContent as Record<string, unknown>).code, 'MYSQL_MIGRATION_ADMIN_INVALID_ARGUMENT');
    assert.equal(invalid.executeOptions, undefined);
    assert.equal(invalid.auditLines.length, 0);
  } finally {
    await invalid.application.close();
  }
});

test('returns an unknown outcome and verification advice after a post-submission timeout', async () => {
  const timeout = Object.assign(new Error('socket timed out after synthetic-migration-password'), { code: 'ETIMEDOUT' });
  const context = await connectedApplication({
    execute: () => {
      throw timeout;
    },
  });
  try {
    const response = await context.request('tools/call', { name: 'create_migration_principal', arguments: argumentsFor() });

    assert.equal(response.result?.isError, true);
    assert.deepEqual(response.result?.structuredContent, {
      code: 'MYSQL_MIGRATION_ADMIN_OUTCOME_UNKNOWN',
      message: 'The migration-administration outcome is unknown.',
      retryAdvice: 'VERIFY_STATE_BEFORE_RETRYING',
    });
    assert.equal(context.executeCalls, 1);
    assert.equal(context.auditLines.length, 2);
    assert.equal(JSON.parse(context.auditLines[1]).result, 'indeterminate');
    assert.equal(JSON.parse(context.auditLines[1]).retryAdvice, 'VERIFY_STATE_BEFORE_RETRYING');
    assert.doesNotMatch(JSON.stringify(response), /synthetic-migration-password/);
    assert.doesNotMatch(context.auditLines.join('\n'), /synthetic-migration-password/);
  } finally {
    await context.application.close();
  }
});
