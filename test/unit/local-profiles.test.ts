import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';

import { ConfigurationError, loadConnectionConfig, type Environment } from '../../src/config.js';
import { defaultLocalProfilesPath, resolveProfileEnvironment } from '../../src/local-profiles.js';

import { validEnvironment } from './fixtures.js';

const profileDocument = JSON.stringify({
  version: 1,
  defaultProfile: 'readonly',
  profiles: {
    readonly: {
      host: 'mysql.example.test',
      port: 3306,
      database: 'example_catalog',
      user: 'mcp_reader',
      passwordEnv: 'MYSQL_MCP_READER_PASSWORD',
      tls: { enabled: true },
    },
  },
});

function regularFile(): { isFile(): boolean; isSymbolicLink(): boolean; mode: number } {
  return { isFile: () => true, isSymbolicLink: () => false, mode: 0o600 };
}

function profileOptions(environment: Environment, document = profileDocument) {
  return {
    environment,
    homeDirectory: '/synthetic/home',
    platform: 'linux' as const,
    lstat: () => regularFile(),
    readFile: () => document,
  };
}

test('uses a stable per-user profile file path on every platform', () => {
  assert.equal(defaultLocalProfilesPath('/synthetic/home'), join('/synthetic/home', '.mysql-mcp-server', 'profiles.json'));
});

test('preserves a complete direct environment without loading profiles', () => {
  const environment = validEnvironment();
  const resolved = resolveProfileEnvironment({
    environment,
    readFile: () => assert.fail('a complete direct environment must not load local profiles'),
  });

  assert.equal(resolved, environment);
});

test('rejects partial direct environments instead of combining them with a local profile', () => {
  const environment = { MYSQL_HOST: 'mysql.example.test' };
  assert.throws(
    () => resolveProfileEnvironment(profileOptions(environment)),
    /local profiles cannot be combined with connection environment settings/u,
  );
});

test('loads a selected profile with a password environment source through the existing connection validator', () => {
  const environment = { MYSQL_MCP_READER_PASSWORD: 'synthetic-password' };
  const resolved = resolveProfileEnvironment(profileOptions(environment));
  const config = loadConnectionConfig(resolved);

  assert.equal(config.host, 'mysql.example.test');
  assert.equal(config.database, 'example_catalog');
  assert.equal(config.password, 'synthetic-password');
  assert.equal(config.tls?.rejectUnauthorized, true);
  assert.equal(config.tls?.verifyIdentity, true);
});

test('rejects a profile that supplies only one side of the client TLS credential pair', () => {
  const document = JSON.stringify({
    version: 1,
    defaultProfile: 'migration_admin',
    profiles: {
      migration_admin: {
        host: 'mysql.example.test',
        database: 'catalog',
        user: 'migration_admin',
        passwordEnv: 'MYSQL_MCP_MIGRATION_ADMIN_PASSWORD',
        tls: { enabled: true, certFile: '/synthetic/client-cert.pem' },
      },
    },
  });

  assert.throws(
    () => resolveProfileEnvironment(profileOptions({ MYSQL_MCP_MIGRATION_ADMIN_PASSWORD: 'synthetic-password' }, document)),
    /local profile configuration is invalid/u,
  );
});

test('accepts a named profile and refuses names that are not present', () => {
  const document = JSON.stringify({
    version: 1,
    defaultProfile: 'readonly',
    profiles: {
      readonly: { host: 'mysql.example.test', database: 'catalog', user: 'reader', password: 'synthetic-password' },
      maintainer: { host: 'mysql.example.test', database: 'catalog', user: 'maintainer', password: 'other-synthetic-password' },
    },
  });
  const resolved = resolveProfileEnvironment({ ...profileOptions({}, document), profile: 'maintainer' });
  assert.equal(resolved.MYSQL_USER, 'maintainer');
  assert.throws(() => resolveProfileEnvironment({ ...profileOptions({}, document), profile: 'absent' }), /does not exist/u);
});

test('does not disclose profile contents when the document is invalid', () => {
  const secret = 'synthetic-profile-secret';
  assert.throws(
    () => resolveProfileEnvironment(profileOptions({}, `{"version":1,"password":"${secret}"}`)),
    (error: unknown) => {
      assert(error instanceof ConfigurationError);
      assert.doesNotMatch(error.message, new RegExp(secret));
      return true;
    },
  );
});

test('requires exactly one password source and validates configuration file security', () => {
  const bothPasswordSources = JSON.stringify({
    version: 1,
    defaultProfile: 'readonly',
    profiles: {
      readonly: {
        host: 'mysql.example.test',
        database: 'catalog',
        user: 'reader',
        password: 'synthetic-password',
        passwordEnv: 'MYSQL_MCP_READER_PASSWORD',
      },
    },
  });
  assert.throws(() => resolveProfileEnvironment(profileOptions({}, bothPasswordSources)), /invalid/u);
  assert.throws(
    () =>
      resolveProfileEnvironment({
        ...profileOptions({ MYSQL_MCP_READER_PASSWORD: 'synthetic-password' }),
        lstat: () => ({ ...regularFile(), mode: 0o644 }),
      }),
    /must not be accessible by group or other users/u,
  );
});

test('requires an absolute profile configuration override and reports missing profiles without their path', () => {
  assert.throws(() => resolveProfileEnvironment({ environment: { MYSQL_MCP_CONFIG_FILE: 'relative.json' } }), /absolute local file path/u);
  const secretPath = '/synthetic/secret/profiles.json';
  assert.throws(
    () =>
      resolveProfileEnvironment({
        environment: { MYSQL_MCP_CONFIG_FILE: secretPath },
        lstat: () => {
          const error = new Error('not found') as Error & { code?: string };
          error.code = 'ENOENT';
          throw error;
        },
      }),
    (error: unknown) => {
      assert(error instanceof ConfigurationError);
      assert.match(error.message, /Run `mysql-mcp-server init-config`/u);
      assert.doesNotMatch(error.message, new RegExp(secretPath));
      return true;
    },
  );
});
