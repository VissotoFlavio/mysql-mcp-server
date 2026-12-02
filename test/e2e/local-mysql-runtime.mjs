/* global URL, console, process */

import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { runE2ePhase, runE2eSuite } from './run.mjs';
import { runDestructiveCleanupFailureScenario, runDestructiveDdlScenarios } from './destructive-ddl-scenarios.mjs';
import { runDmlScenarios } from './dml-scenarios.mjs';
import { runMigrationAdministrationScenarios } from './migration-administration-scenarios.mjs';
import { runReadOnlyScenarios } from './read-only-scenarios.mjs';
import { runStructuralDdlScenarios } from './structural-ddl-scenarios.mjs';

const repositoryRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const composeFile = resolve(repositoryRoot, 'test', 'e2e', 'compose.yaml');
const projectName = 'mysql-mcp-e2e-' + randomUUID().replaceAll('-', '').slice(0, 20);
const environment = {
  ...process.env,
  MYSQL_E2E_ANCHOR_DATABASE: 'mcp_e2e_anchor',
  MYSQL_E2E_ROOT_PASSWORD: randomUUID() + 'A1!',
  MYSQL_E2E_RUNNER_PASSWORD: randomUUID() + 'A1!',
  MYSQL_E2E_RUNNER_USER: 'mcp_e2e_runner',
};
const composeArguments = ['compose', '--project-name', projectName, '--file', composeFile];
let composeAttempted = false;
let cleanupPromise;
let tlsDirectory;

function docker(arguments_) {
  const result = spawnSync('docker', arguments_, {
    cwd: repositoryRoot,
    encoding: 'utf8',
    env: environment,
    shell: false,
    windowsHide: true,
  });

  if (result.error !== undefined || result.status !== 0) {
    throw new Error('The local MySQL E2E runtime command failed.');
  }

  return result.stdout;
}

function resolvePort(output) {
  const address = output.trim();
  const separator = address.lastIndexOf(':');

  if (separator <= 0) {
    throw new Error('The local MySQL E2E runtime did not publish a loopback port.');
  }

  const host = address.slice(0, separator);
  const port = Number(address.slice(separator + 1));

  if (host !== '127.0.0.1' || !Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new Error('The local MySQL E2E runtime did not publish a valid loopback port.');
  }

  return port;
}

function cleanup() {
  cleanupPromise ??= Promise.resolve().then(async () => {
    try {
      if (composeAttempted) {
        docker([...composeArguments, 'down', '--volumes', '--remove-orphans']);
      }
    } finally {
      if (tlsDirectory !== undefined) {
        await rm(tlsDirectory, { recursive: true, force: true });
      }
    }
  });

  return cleanupPromise;
}

function cleanupOnSignal(signal, code) {
  process.once(signal, () => {
    void cleanup()
      .catch(() => {
        process.exitCode = 1;
      })
      .finally(() => process.exit(code));
  });
}

cleanupOnSignal('SIGINT', 130);
cleanupOnSignal('SIGTERM', 143);

async function runLocalE2eSuite() {
  tlsDirectory = await mkdtemp(join(tmpdir(), 'mysql-mcp-e2e-tls-'));
  environment.MYSQL_E2E_TLS_DIRECTORY = tlsDirectory;
  composeAttempted = true;
  docker([...composeArguments, 'up', '--detach', '--wait', '--wait-timeout', '180']);

  const port = resolvePort(docker([...composeArguments, 'port', 'mysql', '3306']));
  const [ca, untrustedCa] = await Promise.all([
    readFile(join(tlsDirectory, 'ca.pem'), 'utf8'),
    readFile(join(tlsDirectory, 'untrusted-ca.pem'), 'utf8'),
  ]);

  if (ca.length === 0 || untrustedCa.length === 0) {
    throw new Error('The local MySQL E2E runtime did not generate TLS material.');
  }

  const runtime = {
    database: environment.MYSQL_E2E_ANCHOR_DATABASE,
    host: '127.0.0.1',
    port,
    tls: {
      ca,
      caFile: join(tlsDirectory, 'ca.pem'),
      untrustedCaFile: join(tlsDirectory, 'untrusted-ca.pem'),
    },
    bootstrap: {
      password: environment.MYSQL_E2E_ROOT_PASSWORD,
      user: 'root',
    },
    writer: {
      password: environment.MYSQL_E2E_RUNNER_PASSWORD,
      user: environment.MYSQL_E2E_RUNNER_USER,
    },
  };

  await runE2ePhase('destructive DDL cleanup', () => runDestructiveCleanupFailureScenario(runtime));
  await runE2eSuite(runtime, async (harness) => {
    await runE2ePhase('read-only', () => runReadOnlyScenarios(harness));
    await runE2ePhase('DML', () => runDmlScenarios(harness));
    await runE2ePhase('structural DDL', () => runStructuralDdlScenarios(harness));
    await runE2ePhase('destructive DDL', () => runDestructiveDdlScenarios(harness));
    await runE2ePhase('migration administration', () => runMigrationAdministrationScenarios(harness));
  });
}

try {
  await runLocalE2eSuite();
  console.log('Local MySQL E2E runtime verified.');
} finally {
  await cleanup();
}
