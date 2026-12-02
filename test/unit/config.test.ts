import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { ConfigurationError, DEFAULTS, loadConnectionConfig } from '../../src/config.js';

import { validEnvironment } from './fixtures.js';

test('loads a bounded connection configuration without capability gates', () => {
  const config = loadConnectionConfig(validEnvironment());

  assert.equal(config.port, DEFAULTS.port);
  assert.equal(config.poolLimit, 2);
  assert.equal(config.queueLimit, DEFAULTS.queueLimit);
  assert.equal(config.connectTimeoutMs, DEFAULTS.connectTimeoutMs);
  assert.equal(config.queryTimeoutMs, DEFAULTS.queryTimeoutMs);
  assert.equal(config.tls, undefined);
});

test('accepts legacy capability variables without letting them alter the connection configuration', () => {
  const baseline = loadConnectionConfig(validEnvironment());
  const configured = loadConnectionConfig(
    validEnvironment({
      MYSQL_DML_ENABLED: 'false',
      MYSQL_DDL_ENABLED: 'false',
      MYSQL_DDL_CREATE_SCHEMA_ENABLED: 'false',
      MYSQL_DDL_DROP_SCHEMA_ENABLED: 'false',
      MYSQL_DDL_DROP_SCHEMA_ALLOWLIST: 'not-used',
      MYSQL_DDL_DROP_VIEW_METADATA_COMPLETE: 'false',
      MYSQL_DDL_DROP_COLUMN_ENABLED: 'false',
      MYSQL_DDL_DROP_COLUMN_METADATA_COMPLETE: 'false',
      MYSQL_DDL_DROP_TABLE_ENABLED: 'false',
      MYSQL_DDL_DROP_TABLE_METADATA_COMPLETE: 'false',
      MYSQL_DDL_TRUNCATE_TABLE_ENABLED: 'false',
      MYSQL_DDL_TRUNCATE_TABLE_METADATA_COMPLETE: 'false',
    }),
  );

  assert.equal(configured.port, baseline.port);
  assert.equal(configured.poolLimit, baseline.poolLimit);
  assert.equal(configured.queryTimeoutMs, baseline.queryTimeoutMs);
});

test('published .env.example needs only required connection values and contains no capability gates', () => {
  const template = readFileSync(new URL('../../.env.example', import.meta.url), 'utf8');
  const environment: Record<string, string> = {};

  for (const line of template.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue;
    const separator = trimmed.indexOf('=');
    assert.notEqual(separator, -1, `expected an environment assignment: ${line}`);
    environment[trimmed.slice(0, separator)] = trimmed.slice(separator + 1);
  }

  assert.equal(/^MYSQL_DML_ENABLED=/mu.test(template), false);
  assert.equal(/^MYSQL_DDL_ENABLED=/mu.test(template), false);
  assert.equal(/^MYSQL_DDL_(?:DROP|CREATE_SCHEMA|TRUNCATE)/mu.test(template), false);
  assert.deepEqual(
    Object.entries(environment)
      .filter(([, value]) => value.length === 0)
      .map(([name]) => name),
    ['MYSQL_HOST', 'MYSQL_DATABASE', 'MYSQL_USER', 'MYSQL_PASSWORD'],
  );

  const config = loadConnectionConfig({
    ...environment,
    MYSQL_HOST: 'mysql.example.test',
    MYSQL_DATABASE: 'demo_catalog',
    MYSQL_USER: 'mcp_user',
    MYSQL_PASSWORD: 'synthetic-password',
  });
  assert.equal(config.port, DEFAULTS.port);
});

test('rejects each required connection setting when missing and preserves secret redaction', () => {
  for (const name of ['MYSQL_HOST', 'MYSQL_DATABASE', 'MYSQL_USER', 'MYSQL_PASSWORD']) {
    const environment = { ...validEnvironment() };
    delete environment[name];
    assert.throws(() => loadConnectionConfig(environment), new RegExp(name));
  }

  const secret = randomUUID();
  assert.throws(
    () => loadConnectionConfig({ ...validEnvironment(), MYSQL_PASSWORD: secret, MYSQL_PORT: 'invalid' }),
    (error: unknown) => {
      assert(error instanceof ConfigurationError);
      assert.doesNotMatch(error.message, new RegExp(secret));
      return true;
    },
  );
});

test('retains bounded numeric and TLS validation', () => {
  assert.throws(() => loadConnectionConfig(validEnvironment({ MYSQL_PORT: '0' })), /MYSQL_PORT must be between/);
  assert.throws(() => loadConnectionConfig(validEnvironment({ MYSQL_POOL_LIMIT: '3' })), /MYSQL_POOL_LIMIT must be between/);
  assert.throws(() => loadConnectionConfig(validEnvironment({ MYSQL_TLS: 'sometimes' })), /MYSQL_TLS must be true or false/);
  assert.throws(() => loadConnectionConfig(validEnvironment({ MYSQL_TLS_CA_FILE: randomUUID() })), /MYSQL_TLS must be true/);
  assert.throws(
    () => loadConnectionConfig(validEnvironment({ MYSQL_TLS: 'true', MYSQL_TLS_CERT_FILE: 'synthetic-client-cert.pem' })),
    /MYSQL_TLS_CERT_FILE and MYSQL_TLS_KEY_FILE must be provided together/u,
  );
  assert.throws(
    () => loadConnectionConfig(validEnvironment({ MYSQL_TLS: 'true', MYSQL_TLS_KEY_FILE: 'synthetic-client-key.pem' })),
    /MYSQL_TLS_CERT_FILE and MYSQL_TLS_KEY_FILE must be provided together/u,
  );
});

test('loads verified TLS material only from externally supplied paths', () => {
  const config = loadConnectionConfig(
    validEnvironment({
      MYSQL_TLS: 'true',
      MYSQL_TLS_CA_FILE: 'synthetic-ca.pem',
      MYSQL_TLS_CERT_FILE: 'synthetic-client-cert.pem',
      MYSQL_TLS_KEY_FILE: 'synthetic-client-key.pem',
    }),
    {
      readFile: (path) => `certificate:${path}`,
    },
  );

  assert.deepEqual(config.tls, {
    rejectUnauthorized: true,
    verifyIdentity: true,
    ca: 'certificate:synthetic-ca.pem',
    cert: 'certificate:synthetic-client-cert.pem',
    key: 'certificate:synthetic-client-key.pem',
  });
});
