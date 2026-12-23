/* global URL, clearTimeout, process, setTimeout */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

import mysql from 'mysql2/promise';

const repositoryRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const serverEntrypoint = resolve(repositoryRoot, 'dist', 'server.js');
const responseTimeoutMs = 40_000;
const auditTimeoutMs = 10_000;
const shutdownTimeoutMs = 5_000;
const maximumAuditEventCount = 64;
const maximumAuditLineLength = 8_192;
const auditedEventNames = new Set(['ddl_attempt', 'dml_attempt', 'migration_administration_attempt']);

export const E2E_FIXTURES = Object.freeze({
  database: 'mcp_e2e_anchor',
  profiles: Object.freeze({
    migrationAdmin: 'migration_admin',
    migrationExecutor: 'migration_executor',
    migrationExecutorUntrusted: 'migration_executor_untrusted',
    migrationLimited: 'migration_limited',
    reader: 'reader',
    writer: 'writer',
  }),
  schemas: Object.freeze({ destructive: 'mcp_e2e_destructive', migration: 'mcp_e2e_migration', structural: 'mcp_e2e_structural' }),
  users: Object.freeze({
    migrationAdmin: 'mcp_e2e_migration_admin',
    migrationExecutor: 'mcp_e2e_migration_executor',
    migrationLimited: 'mcp_e2e_migration_limited',
    reader: 'mcp_e2e_reader',
    writer: 'mcp_e2e_runner',
  }),
  tables: Object.freeze({
    dml: 'mcp_e2e_mutations',
    destructiveColumn: 'mcp_e2e_destructive_column',
    destructiveIndex: 'mcp_e2e_destructive_index',
    destructiveTable: 'mcp_e2e_destructive_table',
    destructiveTruncate: 'mcp_e2e_destructive_truncate',
    destructiveView: 'mcp_e2e_destructive_view',
    destructiveViewSource: 'mcp_e2e_destructive_view_source',
    relations: 'mcp_e2e_relations',
    records: 'mcp_e2e_records',
    structuralBase: 'mcp_e2e_structural_base',
    structuralChild: 'mcp_e2e_structural_child',
    structuralFinal: 'mcp_e2e_structural_final',
    structuralParent: 'mcp_e2e_structural_parent',
    structuralView: 'mcp_e2e_structural_view',
  }),
});

const migrationToolNames = Object.freeze([
  'create_migration_principal',
  'grant_migration_privileges',
  'revoke_migration_privileges',
  'inspect_binary_log_trust',
  'set_binary_log_trust',
  'create_append_only_trigger',
]);
const mcpProfileNames = Object.freeze([
  E2E_FIXTURES.profiles.reader,
  E2E_FIXTURES.profiles.writer,
  E2E_FIXTURES.profiles.migrationAdmin,
  E2E_FIXTURES.profiles.migrationLimited,
]);

class SanitizedE2eError extends Error {}

function failure(message = 'The E2E MCP stdio harness could not complete the disposable test run.') {
  return new SanitizedE2eError(message);
}

// Labels must be supplied by the suite, never by the server or the database.
export async function runE2ePhase(label, run) {
  try {
    return await run();
  } catch (error) {
    if (error instanceof SanitizedE2eError) throw error;
    throw failure('The disposable E2E phase failed: ' + label + '.');
  }
}

function object(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function result(response) {
  if (!object(response) || response.error !== undefined || !object(response.result)) throw failure();
  return response.result;
}

function assertRuntime(runtime) {
  if (
    !object(runtime) ||
    runtime.host !== 'localhost' ||
    runtime.database !== E2E_FIXTURES.database ||
    !Number.isSafeInteger(runtime.port) ||
    runtime.port < 1 ||
    runtime.port > 65_535 ||
    typeof runtime.tls?.ca !== 'string' ||
    runtime.tls.ca.length === 0 ||
    typeof runtime.tls.caFile !== 'string' ||
    runtime.tls.caFile.length === 0 ||
    typeof runtime.tls.untrustedCaFile !== 'string' ||
    runtime.tls.untrustedCaFile.length === 0 ||
    typeof runtime.bootstrap?.user !== 'string' ||
    typeof runtime.bootstrap?.password !== 'string' ||
    runtime.bootstrap.password.length === 0 ||
    runtime.writer?.user !== E2E_FIXTURES.users.writer ||
    typeof runtime.writer?.password !== 'string' ||
    runtime.writer.password.length === 0
  ) {
    throw failure();
  }
}

function createProfiles(runtime) {
  const secrets = Object.freeze({
    MYSQL_E2E_MIGRATION_ADMIN_PASSWORD: randomUUID() + 'A1!',
    MYSQL_E2E_MIGRATION_EXECUTOR_PASSWORD: randomUUID() + "A1!\\'",
    MYSQL_E2E_MIGRATION_LIMITED_PASSWORD: randomUUID() + 'A1!',
    MYSQL_E2E_READER_PASSWORD: randomUUID() + 'A1!',
    MYSQL_E2E_WRITER_PASSWORD: runtime.writer.password,
  });
  const profile = (user, passwordEnv, database = runtime.database, caFile = runtime.tls.caFile) => ({
    host: runtime.host,
    port: runtime.port,
    database,
    user,
    passwordEnv,
    tls: { enabled: true, caFile },
  });

  return Object.freeze({
    document: Object.freeze({
      version: 1,
      defaultProfile: E2E_FIXTURES.profiles.reader,
      profiles: Object.freeze({
        [E2E_FIXTURES.profiles.reader]: profile(E2E_FIXTURES.users.reader, 'MYSQL_E2E_READER_PASSWORD'),
        [E2E_FIXTURES.profiles.writer]: profile(E2E_FIXTURES.users.writer, 'MYSQL_E2E_WRITER_PASSWORD'),
        [E2E_FIXTURES.profiles.migrationAdmin]: profile(E2E_FIXTURES.users.migrationAdmin, 'MYSQL_E2E_MIGRATION_ADMIN_PASSWORD'),
        [E2E_FIXTURES.profiles.migrationExecutor]: profile(
          E2E_FIXTURES.users.migrationExecutor,
          'MYSQL_E2E_MIGRATION_EXECUTOR_PASSWORD',
          E2E_FIXTURES.schemas.migration,
        ),
        [E2E_FIXTURES.profiles.migrationExecutorUntrusted]: profile(
          E2E_FIXTURES.users.migrationExecutor,
          'MYSQL_E2E_MIGRATION_EXECUTOR_PASSWORD',
          E2E_FIXTURES.schemas.migration,
          runtime.tls.untrustedCaFile,
        ),
        [E2E_FIXTURES.profiles.migrationLimited]: profile(E2E_FIXTURES.users.migrationLimited, 'MYSQL_E2E_MIGRATION_LIMITED_PASSWORD'),
      }),
    }),
    secrets,
  });
}

function serverEnvironment(configPath, profile, secrets) {
  const environment = { ...process.env };
  for (const key of Object.keys(environment)) {
    if (key.startsWith('MYSQL_')) delete environment[key];
  }

  Object.assign(environment, secrets, { MYSQL_MCP_CONFIG_FILE: configPath });
  if (migrationAdministrationEnabled(profile)) {
    Object.assign(environment, {
      MYSQL_MIGRATION_ADMIN_CREATE_APPEND_ONLY_TRIGGER_ENABLED: 'true',
      MYSQL_MIGRATION_ADMIN_CREATE_PRINCIPAL_ENABLED: 'true',
      MYSQL_MIGRATION_ADMIN_GRANT_PRIVILEGES_ENABLED: 'true',
      MYSQL_MIGRATION_ADMIN_REVOKE_PRIVILEGES_ENABLED: 'true',
      MYSQL_MIGRATION_ADMIN_BINARY_LOG_TRUST_ENABLED: 'true',
      MYSQL_MIGRATION_ADMIN_CREDENTIAL_REFERENCES: JSON.stringify({
        migration_executor: { passwordEnv: 'MYSQL_E2E_MIGRATION_EXECUTOR_PASSWORD' },
      }),
    });
  }
  return environment;
}

function migrationAdministrationEnabled(profile) {
  return profile === E2E_FIXTURES.profiles.migrationAdmin || profile === E2E_FIXTURES.profiles.migrationLimited;
}

function verifyProfile(profile, environment) {
  return new Promise((resolveVerification, rejectVerification) => {
    const child = spawn(process.execPath, [serverEntrypoint, 'verify-config', '--profile', profile], {
      cwd: repositoryRoot,
      env: environment,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    const timeout = setTimeout(() => {
      child.kill();
      rejectVerification(failure());
    }, responseTimeoutMs);
    const append = (stream, value) => {
      const next = stream === 'stdout' ? stdout + value : stderr + value;
      if (next.length > maximumAuditLineLength) {
        child.kill();
        rejectVerification(failure());
        return;
      }
      if (stream === 'stdout') stdout = next;
      else stderr = next;
    };

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (value) => append('stdout', value));
    child.stderr.on('data', (value) => append('stderr', value));
    child.once('error', () => {
      clearTimeout(timeout);
      rejectVerification(failure());
    });
    child.once('close', (exitCode, signal) => {
      clearTimeout(timeout);
      if (signal !== null) {
        rejectVerification(failure());
        return;
      }
      resolveVerification(Object.freeze({ exitCode, stderr, stdout }));
    });
  });
}

function createStdioClient(profile, environment) {
  const child = spawn(process.execPath, [serverEntrypoint, '--profile', profile], {
    cwd: repositoryRoot,
    env: environment,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const auditEvents = [];
  let stderrRemainder = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    const lines = (stderrRemainder + chunk).split(/\r?\n/u);
    stderrRemainder = lines.pop() ?? '';
    if (stderrRemainder.length > maximumAuditLineLength) stderrRemainder = '';

    for (const line of lines) {
      if (line.length > maximumAuditLineLength) continue;
      try {
        const event = JSON.parse(line);
        if (!object(event) || !auditedEventNames.has(event.event)) continue;
        auditEvents.push(event);
        if (auditEvents.length > maximumAuditEventCount) auditEvents.shift();
      } catch {
        // Audit collection is intentionally best effort and never prints child stderr.
      }
    }
  });
  const readline = createInterface({ input: child.stdout });
  const queued = [];
  let pending;
  let nextId = 1;

  function rejectPending() {
    if (pending === undefined) return;
    clearTimeout(pending.timeout);
    pending.reject(failure());
    pending = undefined;
  }

  readline.on('line', (line) => {
    if (pending === undefined) {
      queued.push(line);
      return;
    }
    const next = pending;
    pending = undefined;
    clearTimeout(next.timeout);
    next.resolve(line);
  });
  child.once('error', rejectPending);
  child.once('exit', rejectPending);

  function nextLine(label) {
    if (queued.length > 0) return Promise.resolve(queued.shift());
    return new Promise((resolveLine, rejectLine) => {
      const timeout = setTimeout(() => {
        pending = undefined;
        rejectLine(failure('The MCP stdio response timed out: ' + label + '.'));
      }, responseTimeoutMs);
      pending = { resolve: resolveLine, reject: rejectLine, timeout };
    });
  }

  async function request(method, params) {
    if (child.exitCode !== null) throw failure();
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params })}\n`);
    const line = await nextLine(method === 'tools/call' ? params.name : method);
    try {
      const reply = JSON.parse(line);
      if (reply.method !== 'elicitation/create') return reply;
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: reply.id, result: { action: 'accept', content: { approve: true } } }) + '\n');
      return JSON.parse(await nextLine(params.name));
    } catch {
      throw failure();
    }
  }

  async function close() {
    readline.close();
    if (child.exitCode !== null) return;
    child.stdin.end();
    const exited = await new Promise((resolveExit) => {
      const timeout = setTimeout(() => {
        child.off('exit', onExit);
        resolveExit(false);
      }, shutdownTimeoutMs);
      const onExit = () => {
        clearTimeout(timeout);
        resolveExit(true);
      };
      child.once('exit', onExit);
    });
    if (exited === false && child.exitCode === null) child.kill();
  }

  return Object.freeze({
    async initialize() {
      result(
        await request('initialize', {
          protocolVersion: '2025-06-18',
          capabilities: { elicitation: { form: {} } },
          clientInfo: { name: 'mysql-mcp-e2e', version: '1.0.0' },
        }),
      );
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`);
    },
    async listTools() {
      const tools = result(await request('tools/list', {})).tools;
      if (!Array.isArray(tools) || tools.some((tool) => !object(tool) || typeof tool.name !== 'string')) throw failure();
      return tools.map((tool) => tool.name);
    },
    async callTool(name, arguments_) {
      return result(await request('tools/call', { name, arguments: arguments_ }));
    },
    async waitForAuditEvents(eventName, expectedCount) {
      if (!auditedEventNames.has(eventName) || !Number.isSafeInteger(expectedCount) || expectedCount < 1) throw failure();
      const deadline = Date.now() + auditTimeoutMs;
      let events = auditEvents.filter((event) => event.event === eventName);
      while (events.length < expectedCount) {
        if (Date.now() >= deadline) throw failure();
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 10));
        events = auditEvents.filter((event) => event.event === eventName);
      }
      return events;
    },
    async waitForAuditOperationEvents(eventName, operationIds) {
      if (
        !auditedEventNames.has(eventName) ||
        !Array.isArray(operationIds) ||
        operationIds.length === 0 ||
        operationIds.some((operationId) => typeof operationId !== 'string' || operationId.length === 0) ||
        new Set(operationIds).size !== operationIds.length
      ) {
        throw failure();
      }
      const expectedIds = new Set(operationIds);
      const deadline = Date.now() + auditTimeoutMs;
      let events = auditEvents.filter((event) => event.event === eventName && expectedIds.has(event.operationId));
      while (events.length < operationIds.length * 2) {
        if (Date.now() >= deadline) throw failure();
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 10));
        events = auditEvents.filter((event) => event.event === eventName && expectedIds.has(event.operationId));
      }
      return events;
    },
    close,
  });
}

class CleanupRegistry {
  #entries = [];

  defer(callback) {
    this.#entries.push(callback);
  }

  async dispose() {
    let failed = false;
    for (const callback of this.#entries.splice(0).reverse()) {
      try {
        await callback();
      } catch {
        failed = true;
      }
    }
    if (failed) throw failure('The E2E MCP stdio harness could not safely clean up its disposable resources.');
  }
}

export class E2eHarness {
  #cleanup = new CleanupRegistry();
  #clients = new Map();
  #configPath;
  #profiles;
  #runtime;

  constructor(runtime) {
    assertRuntime(runtime);
    this.#runtime = runtime;
    this.#profiles = createProfiles(runtime);
  }

  get fixtures() {
    return E2E_FIXTURES;
  }

  deferCleanup(callback) {
    this.#cleanup.defer(callback);
  }

  deferSchemaCleanup(schema) {
    if (!Object.values(E2E_FIXTURES.schemas).includes(schema)) throw failure();
    this.#cleanup.defer(() => this.#dropFixtureSchema(schema));
  }

  deferMigrationExecutorCleanup() {
    this.#cleanup.defer(() => this.#dropFixtureAccount(E2E_FIXTURES.users.migrationExecutor));
  }

  async client(profile) {
    const client = this.#clients.get(profile);
    if (client === undefined) throw failure();
    return client;
  }

  async connectBootstrap() {
    return mysql.createConnection(this.#bootstrapOptions());
  }

  async connectMigrationExecutor(database) {
    if (!Object.values(E2E_FIXTURES.schemas).includes(database)) throw failure();
    return mysql.createConnection({
      ...this.#bootstrapOptions(),
      database,
      password: this.#profiles.secrets.MYSQL_E2E_MIGRATION_EXECUTOR_PASSWORD,
      user: E2E_FIXTURES.users.migrationExecutor,
    });
  }

  async assertMigrationExecutorUsesCachingSha2Password() {
    const connection = await this.connectBootstrap();
    try {
      const [rows] = await connection.execute('SELECT plugin FROM mysql.user WHERE User = ? AND Host = ? LIMIT 2', [
        E2E_FIXTURES.users.migrationExecutor,
        '%',
      ]);
      if (!Array.isArray(rows) || rows.length !== 1 || rows[0].plugin !== 'caching_sha2_password') throw failure();
    } finally {
      await connection.end().catch(() => undefined);
    }
  }

  async assertMigrationExecutorTlsProfile() {
    if (this.#configPath === undefined) throw failure();
    const environment = serverEnvironment(this.#configPath, E2E_FIXTURES.profiles.migrationExecutor, this.#profiles.secrets);
    const verified = await verifyProfile(E2E_FIXTURES.profiles.migrationExecutor, environment);
    if (verified.exitCode !== 0) throw failure('The verified TLS profile did not exit successfully.');
    if (verified.stdout !== '') throw failure('The verified TLS profile returned unexpected standard output.');
    if (verified.stderr !== 'MySQL MCP profile connectivity verified.\n')
      throw failure('The verified TLS profile returned an unexpected success contract.');

    const untrusted = await verifyProfile(E2E_FIXTURES.profiles.migrationExecutorUntrusted, environment);
    const expectedFailure =
      'Unable to start MySQL MCP server: [MYSQL_CONNECTION_TLS_FAILED] TLS negotiation or verification failed. Verify trusted TLS material and the server identity.\n';
    if (untrusted.exitCode !== 1) throw failure('The untrusted TLS profile did not fail as expected.');
    if (untrusted.stdout !== '') throw failure('The untrusted TLS profile returned unexpected standard output.');
    if (untrusted.stderr !== expectedFailure) throw failure('The untrusted TLS profile did not return the redacted TLS diagnostic.');
  }

  async assertTableExists(table) {
    assert.equal(await this.#tableCount(table), 1);
  }

  async assertTableAbsent(table) {
    assert.equal(await this.#tableCount(table), 0);
  }

  async prepareReadOnlyFixtures() {
    const connection = await mysql.createConnection(this.#bootstrapOptions());
    try {
      await connection.query(
        `CREATE TABLE \`${E2E_FIXTURES.tables.records}\` (record_id INT NOT NULL, label VARCHAR(32) NOT NULL, PRIMARY KEY (record_id)) ENGINE=InnoDB`,
      );
      this.#cleanup.defer(() => this.#dropFixtureTable(E2E_FIXTURES.tables.records));
      await connection.query(
        `CREATE TABLE \`${E2E_FIXTURES.tables.relations}\` (relation_id INT NOT NULL, record_id INT NOT NULL, PRIMARY KEY (relation_id), CONSTRAINT \`mcp_e2e_relations_record_fk\` FOREIGN KEY (record_id) REFERENCES \`${E2E_FIXTURES.tables.records}\` (record_id)) ENGINE=InnoDB`,
      );
      this.#cleanup.defer(() => this.#dropFixtureTable(E2E_FIXTURES.tables.relations));
      await connection.execute(`INSERT INTO \`${E2E_FIXTURES.tables.records}\` (record_id, label) VALUES (?, ?), (?, ?)`, [1, 'alpha', 2, 'beta']);
      await connection.execute(`INSERT INTO \`${E2E_FIXTURES.tables.relations}\` (relation_id, record_id) VALUES (?, ?)`, [1, 1]);
    } finally {
      await connection.end().catch(() => undefined);
    }
  }

  async prepareDmlFixture() {
    const connection = await mysql.createConnection(this.#bootstrapOptions());
    try {
      await connection.query(
        `CREATE TABLE \`${E2E_FIXTURES.tables.dml}\` (record_id INT NOT NULL, label VARCHAR(32) NOT NULL, PRIMARY KEY (record_id)) ENGINE=InnoDB`,
      );
      this.#cleanup.defer(() => this.#dropFixtureTable(E2E_FIXTURES.tables.dml));
    } finally {
      await connection.end().catch(() => undefined);
    }
  }

  async #tableCount(table) {
    const connection = await mysql.createConnection(this.#bootstrapOptions());
    try {
      const [rows] = await connection.execute(
        "SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND TABLE_TYPE = 'BASE TABLE'",
        [this.#runtime.database, table],
      );
      return rows.length;
    } finally {
      await connection.end().catch(() => undefined);
    }
  }

  async start() {
    const bootstrap = await mysql.createConnection(this.#bootstrapOptions());
    this.#cleanup.defer(() => bootstrap.end());
    const [schemas] = await bootstrap.execute('SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?', [this.#runtime.database]);
    if (schemas.length !== 1) throw failure();

    await this.#createAccount(bootstrap, E2E_FIXTURES.users.reader, this.#profiles.secrets.MYSQL_E2E_READER_PASSWORD);
    await bootstrap.query(`GRANT SELECT, SHOW VIEW ON \`${E2E_FIXTURES.database}\`.* TO '${E2E_FIXTURES.users.reader}'@'%'`);
    await this.#createAccount(bootstrap, E2E_FIXTURES.users.migrationAdmin, this.#profiles.secrets.MYSQL_E2E_MIGRATION_ADMIN_PASSWORD);
    await bootstrap.query(`GRANT ALL PRIVILEGES ON *.* TO '${E2E_FIXTURES.users.migrationAdmin}'@'%' WITH GRANT OPTION`);
    await this.#createAccount(bootstrap, E2E_FIXTURES.users.migrationLimited, this.#profiles.secrets.MYSQL_E2E_MIGRATION_LIMITED_PASSWORD);
    await bootstrap.query(`GRANT SELECT ON \`${E2E_FIXTURES.database}\`.* TO '${E2E_FIXTURES.users.migrationLimited}'@'%'`);
    await bootstrap.query(`GRANT SELECT ON mysql.user TO '${E2E_FIXTURES.users.migrationLimited}'@'%'`);

    const directory = await mkdtemp(join(tmpdir(), 'mysql-mcp-e2e-'));
    this.#cleanup.defer(() => rm(directory, { recursive: true, force: true }));
    const configPath = join(directory, 'profiles.json');
    await writeFile(configPath, `${JSON.stringify(this.#profiles.document, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    this.#configPath = configPath;

    for (const profile of mcpProfileNames) {
      const client = createStdioClient(profile, serverEnvironment(configPath, profile, this.#profiles.secrets));
      this.#clients.set(profile, client);
      this.#cleanup.defer(() => client.close());
      await client.initialize();
      this.#assertTools(await client.listTools());
      await client.callTool('list_accessible_schemas', {});
    }

    return this;
  }

  async close() {
    await this.#cleanup.dispose();
  }

  #bootstrapOptions() {
    return {
      host: this.#runtime.host,
      port: this.#runtime.port,
      user: this.#runtime.bootstrap.user,
      password: this.#runtime.bootstrap.password,
      database: this.#runtime.database,
      ssl: { ca: this.#runtime.tls.ca, rejectUnauthorized: true },
    };
  }

  async #dropFixtureTable(table) {
    const connection = await mysql.createConnection(this.#bootstrapOptions());
    try {
      await connection.query(`DROP TABLE IF EXISTS \`${table}\``);
    } finally {
      await connection.end().catch(() => undefined);
    }
  }

  async #dropFixtureSchema(schema) {
    const connection = await mysql.createConnection(this.#bootstrapOptions());
    try {
      await connection.query(`DROP DATABASE IF EXISTS \`${schema}\``);
    } finally {
      await connection.end().catch(() => undefined);
    }
  }

  async #dropFixtureAccount(user) {
    if (user !== E2E_FIXTURES.users.migrationExecutor) throw failure();
    const connection = await mysql.createConnection(this.#bootstrapOptions());
    try {
      await connection.query(`DROP USER IF EXISTS '${user}'@'%'`);
    } finally {
      await connection.end().catch(() => undefined);
    }
  }

  async #createAccount(connection, user, password) {
    await connection.query(`CREATE USER '${user}'@'%' IDENTIFIED BY ?`, [password]);
    this.#cleanup.defer(() => connection.query(`DROP USER IF EXISTS '${user}'@'%'`));
  }

  #assertTools(tools) {
    if (!tools.includes('list_accessible_schemas')) throw failure();
    const migrationEnabled = migrationToolNames.every((name) => tools.includes(name));
    if (!migrationEnabled || !tools.includes('execute_sql')) throw failure();
  }
}

export async function runE2eSuite(runtime, scenario = async () => undefined) {
  const harness = new E2eHarness(runtime);
  let failureResult;
  let scenarioResult;
  try {
    await harness.start();
    await harness.assertTableAbsent(harness.fixtures.tables.records);
    scenarioResult = await scenario(harness);
  } catch (error) {
    failureResult = error instanceof SanitizedE2eError ? error : failure();
  }
  try {
    await harness.close();
  } catch {
    failureResult ??= failure('The E2E MCP stdio harness could not safely clean up its disposable resources.');
  }
  if (failureResult !== undefined) throw failureResult;
  return scenarioResult;
}
