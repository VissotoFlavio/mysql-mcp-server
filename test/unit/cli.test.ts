import assert from 'node:assert/strict';
import test from 'node:test';

import { configureVerifiedTlsProfile, parseCliCommand, runCli } from '../../src/cli.js';
import { ConfigurationError } from '../../src/config.js';

test('parses the bounded profile command surface', () => {
  assert.deepEqual(parseCliCommand([]), { name: 'serve' });
  assert.deepEqual(parseCliCommand(['--profile', 'readonly']), { name: 'serve', profile: 'readonly' });
  assert.deepEqual(parseCliCommand(['init-config', '--profile', 'sandbox']), { name: 'init-config', profile: 'sandbox' });
  assert.deepEqual(parseCliCommand(['verify-config']), { name: 'verify-config', profile: undefined });
  assert.deepEqual(parseCliCommand(['remove-config', '--yes']), { name: 'remove-config', yes: true });
  assert.throws(() => parseCliCommand(['--config', 'arbitrary.json']), ConfigurationError);
  assert.throws(() => parseCliCommand(['--profile', '../invalid']), ConfigurationError);
  assert.throws(() => parseCliCommand(['--profile', '__proto__']), ConfigurationError);
});

test('dispatches profile verification without starting the MCP stdio server', async () => {
  let verifiedProfile: string | undefined;
  let started = false;
  await runCli(['verify-config', '--profile', 'readonly'], {
    environment: {},
    io: { input: process.stdin, output: process.stderr },
    startServer: async () => {
      started = true;
    },
    verify: async (_environment, profile) => {
      verifiedProfile = profile;
    },
  });

  assert.equal(verifiedProfile, 'readonly');
  assert.equal(started, false);
});

test('configures optional verified TLS without reading files or opening a database connection', async () => {
  const answers = ['yes', '/synthetic/ca.pem', '/synthetic/client-cert.pem', '/synthetic/client-key.pem'];
  const profile: Record<string, unknown> = {};

  await configureVerifiedTlsProfile(async () => {
    const answer = answers.shift();
    if (answer === undefined) throw new Error('unexpected TLS wizard prompt');
    return answer;
  }, profile);

  assert.deepEqual(profile, {
    tls: {
      enabled: true,
      caFile: '/synthetic/ca.pem',
      certFile: '/synthetic/client-cert.pem',
      keyFile: '/synthetic/client-key.pem',
    },
  });
  assert.equal(answers.length, 0);
});

test('allows declining the optional TLS wizard path and rejects invalid choices', async () => {
  const profile: Record<string, unknown> = {};
  await configureVerifiedTlsProfile(async () => 'no', profile);
  assert.deepEqual(profile, {});
  await assert.rejects(() => configureVerifiedTlsProfile(async () => 'maybe', {}), ConfigurationError);
});

test('allows verified TLS with system trust and without a client certificate', async () => {
  const answers = ['yes', '', ''];
  const profile: Record<string, unknown> = {};

  await configureVerifiedTlsProfile(async () => {
    const answer = answers.shift();
    if (answer === undefined) throw new Error('unexpected TLS wizard prompt');
    return answer;
  }, profile);

  assert.deepEqual(profile, { tls: { enabled: true } });
  assert.equal(answers.length, 0);
});
