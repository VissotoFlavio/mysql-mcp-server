import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';

import {
  MigrationAdministrationCapabilityDisabledError,
  MigrationAdministrationConfigurationError,
  MigrationAdministrationConflictError,
  MigrationAdministrationExecutionError,
  MigrationAdministrationInputError,
  MigrationAdministrationPermissionError,
  assertMigrationAdministrationConfirmation,
  createMigrationAdministrationAuditAttempt,
  createMigrationAdministrationConfirmation,
  loadMigrationAdministrationConfig,
  resolveMigrationPrincipalPassword,
  toSafeMigrationAdministrationOutcome,
} from '../../src/migration-administration.js';

import { validEnvironment } from './fixtures.js';

const references = JSON.stringify({ migration_executor: { passwordEnv: 'MYSQL_MIGRATION_EXECUTOR_PASSWORD' } });

test('loads independently disabled migration-administration capabilities and a strict credential-reference map', () => {
  const disabled = loadMigrationAdministrationConfig(validEnvironment());
  assert.deepEqual(disabled.enabled, {
    create_migration_principal: false,
    grant_migration_privileges: false,
    revoke_migration_privileges: false,
    inspect_binary_log_trust: false,
    set_binary_log_trust: false,
    create_append_only_trigger: false,
  });

  const enabled = loadMigrationAdministrationConfig(
    validEnvironment({
      MYSQL_MIGRATION_ADMIN_CREATE_PRINCIPAL_ENABLED: 'true',
      MYSQL_MIGRATION_ADMIN_GRANT_PRIVILEGES_ENABLED: 'false',
      MYSQL_MIGRATION_ADMIN_REVOKE_PRIVILEGES_ENABLED: 'true',
      MYSQL_MIGRATION_ADMIN_BINARY_LOG_TRUST_ENABLED: 'true',
      MYSQL_MIGRATION_ADMIN_CREATE_APPEND_ONLY_TRIGGER_ENABLED: 'true',
      MYSQL_MIGRATION_ADMIN_CREDENTIAL_REFERENCES: references,
    }),
  );
  assert.equal(enabled.enabled.create_migration_principal, true);
  assert.equal(enabled.enabled.grant_migration_privileges, false);
  assert.equal(enabled.enabled.revoke_migration_privileges, true);
  assert.equal(enabled.enabled.inspect_binary_log_trust, true);
  assert.equal(enabled.enabled.set_binary_log_trust, true);
  assert.equal(enabled.enabled.create_append_only_trigger, true);
  assert.deepEqual(enabled.credentialReferences.migration_executor, { passwordEnv: 'MYSQL_MIGRATION_EXECUTOR_PASSWORD' });
});

test('rejects malformed capability settings and secret-reference definitions without disclosing secret values', () => {
  const secret = randomUUID();
  for (const environment of [
    validEnvironment({ MYSQL_MIGRATION_ADMIN_GRANT_PRIVILEGES_ENABLED: 'yes' }),
    validEnvironment({ MYSQL_MIGRATION_ADMIN_REVOKE_PRIVILEGES_ENABLED: 'yes' }),
    validEnvironment({ MYSQL_MIGRATION_ADMIN_BINARY_LOG_TRUST_ENABLED: 'yes' }),
    validEnvironment({ MYSQL_MIGRATION_ADMIN_CREATE_PRINCIPAL_ENABLED: 'true' }),
    validEnvironment({ MYSQL_MIGRATION_ADMIN_CREDENTIAL_REFERENCES: JSON.stringify({ migration_executor: { password: secret } }) }),
    validEnvironment({ MYSQL_MIGRATION_ADMIN_CREDENTIAL_REFERENCES: JSON.stringify({ migration_executor: { passwordEnv: 'invalid-name' } }) }),
  ]) {
    assert.throws(
      () => loadMigrationAdministrationConfig(environment),
      (error: unknown) => {
        assert(error instanceof MigrationAdministrationConfigurationError);
        assert.doesNotMatch(error.message, new RegExp(secret));
        return true;
      },
    );
  }
});

test('resolves only an enabled named credential reference and never includes the password in configuration errors', () => {
  const password = randomUUID();
  const environment = validEnvironment({
    MYSQL_MIGRATION_ADMIN_CREATE_PRINCIPAL_ENABLED: 'true',
    MYSQL_MIGRATION_ADMIN_CREDENTIAL_REFERENCES: references,
    MYSQL_MIGRATION_EXECUTOR_PASSWORD: password,
  });
  const config = loadMigrationAdministrationConfig(environment);
  assert.equal(resolveMigrationPrincipalPassword(config, 'migration_executor', environment), password);
  assert.throws(() => resolveMigrationPrincipalPassword(config, 'unknown_reference', environment), MigrationAdministrationConfigurationError);
  assert.throws(
    () =>
      resolveMigrationPrincipalPassword(
        config,
        'migration_executor',
        validEnvironment({ MYSQL_MIGRATION_ADMIN_CREATE_PRINCIPAL_ENABLED: 'true', MYSQL_MIGRATION_ADMIN_CREDENTIAL_REFERENCES: references }),
      ),
    (error: unknown) => {
      assert(error instanceof MigrationAdministrationConfigurationError);
      assert.doesNotMatch(error.message, new RegExp(password));
      return true;
    },
  );
  assert.throws(
    () => resolveMigrationPrincipalPassword(loadMigrationAdministrationConfig(validEnvironment()), 'migration_executor', environment),
    MigrationAdministrationCapabilityDisabledError,
  );
});

test('requires a deterministic confirmation bound to the exact operation and target', () => {
  const target = { kind: 'table' as const, schema: 'application', table: 'event_log' };
  const confirmation = createMigrationAdministrationConfirmation('grant_migration_privileges', target);
  assert.equal(confirmation, 'confirm:grant_migration_privileges:{"kind":"table","schema":"application","table":"event_log"}');
  assert.doesNotThrow(() => assertMigrationAdministrationConfirmation('grant_migration_privileges', target, confirmation));
  assert.throws(
    () => assertMigrationAdministrationConfirmation('grant_migration_privileges', { ...target, table: 'other_log' }, confirmation),
    MigrationAdministrationInputError,
  );
  assert.throws(
    () => assertMigrationAdministrationConfirmation('create_append_only_trigger', target, confirmation),
    MigrationAdministrationInputError,
  );
});

test('emits a redacted migration-administration audit lifecycle and safe outcomes only', () => {
  const lines: string[] = [];
  const secret = randomUUID();
  const request = {
    operation: 'create_append_only_trigger' as const,
    effectivePrincipal: 'migration_admin@localhost',
    target: {
      kind: 'trigger' as const,
      schema: 'application',
      table: 'orders',
      trigger: 'orders_append_event',
      timing: 'AFTER',
      event: 'INSERT',
      destinationSchema: 'application',
      destinationTable: 'event_log',
      mappings: 'order_id:NEW:id',
    },
  };
  const attempt = createMigrationAdministrationAuditAttempt(request, {
    writer: (line) => lines.push(line),
    operationId: () => 'migration-op',
    now: () => 1_000,
  });
  attempt.markSubmitted();
  const completed = attempt.emit({ error: new MigrationAdministrationExecutionError(true) });
  assert.equal(completed.result, 'indeterminate');
  assert.equal(completed.code, 'MYSQL_MIGRATION_ADMIN_OUTCOME_UNKNOWN');
  assert.equal(completed.retryAdvice, 'VERIFY_STATE_BEFORE_RETRYING');
  assert.equal(lines.length, 2);
  assert.doesNotMatch(lines.join('\n'), /migration_admin@localhost|application|orders|append_event|CREATE TRIGGER|password|secret/iu);
  assert.doesNotMatch(lines.join('\n'), new RegExp(secret));
  assert.match(completed.effectivePrincipalHash, /^[a-f0-9]{64}$/u);
  assert.match(completed.target.hash, /^[a-f0-9]{64}$/u);
});

test('maps only safe migration-administration outcome classes', () => {
  assert.equal(toSafeMigrationAdministrationOutcome(new MigrationAdministrationInputError(), false).code, 'MYSQL_MIGRATION_ADMIN_INVALID_ARGUMENT');
  assert.equal(
    toSafeMigrationAdministrationOutcome(new MigrationAdministrationPermissionError(), true).code,
    'MYSQL_MIGRATION_ADMIN_PERMISSION_DENIED',
  );
  assert.equal(toSafeMigrationAdministrationOutcome(new MigrationAdministrationConflictError(), false).code, 'MYSQL_MIGRATION_ADMIN_CONFLICT');
  assert.equal(toSafeMigrationAdministrationOutcome(new Error('raw secret driver text'), true).code, 'MYSQL_MIGRATION_ADMIN_OUTCOME_UNKNOWN');
});
