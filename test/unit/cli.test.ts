import assert from 'node:assert/strict';
import test from 'node:test';

import { parseCliCommand, runCli } from '../../src/cli.js';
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
