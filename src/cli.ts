import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { createInterface } from 'node:readline/promises';

import { ConfigurationError, type Environment } from './config.js';
import { createConnectionLayer } from './db/pool.js';
import { defaultLocalProfilesPath, isValidProfileName, resolveProfileEnvironment } from './local-profiles.js';
import { startMcpServer } from './server.js';

type ServeCommand = Readonly<{ readonly name: 'serve'; readonly profile?: string }>;
type ProfileCommand = Readonly<{ readonly name: 'init-config' | 'verify-config'; readonly profile?: string }>;
type RemoveCommand = Readonly<{ readonly name: 'remove-config'; readonly yes: boolean }>;
type HelpCommand = Readonly<{ readonly name: 'help' }>;
export type CliCommand = ServeCommand | ProfileCommand | RemoveCommand | HelpCommand;

export interface CliIo {
  readonly input: NodeJS.ReadStream;
  readonly output: NodeJS.WriteStream;
}

export interface CliDependencies {
  readonly environment?: Environment;
  readonly io?: CliIo;
  readonly startServer?: (options: Readonly<{ environment?: Environment; profile?: string }>) => Promise<void>;
  readonly initialize?: (environment: Environment, io: CliIo) => Promise<void>;
  readonly verify?: (environment: Environment, profile: string | undefined) => Promise<void>;
  readonly remove?: (environment: Environment, io: CliIo, yes: boolean) => Promise<void>;
}

const DEFAULT_PROFILE_NAME = 'readonly';

function commandError(): never {
  throw new ConfigurationError('unsupported command line arguments. Run `mysql-mcp-server --help` for supported commands.');
}

function parseProfileOption(arguments_: readonly string[]): string | undefined {
  if (arguments_.length === 0) return undefined;
  if (arguments_.length !== 2 || arguments_[0] !== '--profile' || !isValidProfileName(arguments_[1])) commandError();
  return arguments_[1];
}

export function parseCliCommand(arguments_: readonly string[]): CliCommand {
  if (arguments_.length === 0) return Object.freeze({ name: 'serve' });
  if (arguments_[0] === '--help' && arguments_.length === 1) return Object.freeze({ name: 'help' });
  if (arguments_[0] === '--profile') return Object.freeze({ name: 'serve', profile: parseProfileOption(arguments_) });
  if (arguments_[0] === 'init-config') return Object.freeze({ name: 'init-config', profile: parseProfileOption(arguments_.slice(1)) });
  if (arguments_[0] === 'verify-config') return Object.freeze({ name: 'verify-config', profile: parseProfileOption(arguments_.slice(1)) });
  if (arguments_[0] === 'remove-config' && (arguments_.length === 1 || (arguments_.length === 2 && arguments_[1] === '--yes'))) {
    return Object.freeze({ name: 'remove-config', yes: arguments_[1] === '--yes' });
  }

  return commandError();
}

function requireInteractiveTerminal(io: CliIo, command: 'init-config' | 'remove-config'): void {
  if (io.input.isTTY !== true || io.output.isTTY !== true) {
    throw new ConfigurationError(`${command} requires an interactive terminal and is unavailable over MCP stdio.`);
  }
}

function localConfigPathForMutation(environment: Environment): string {
  if (environment.MYSQL_MCP_CONFIG_FILE !== undefined) {
    throw new ConfigurationError('init-config and remove-config only operate on the standard per-user local profile file.');
  }

  return defaultLocalProfilesPath();
}

function writeUsage(output: NodeJS.WriteStream): void {
  output.write(
    [
      'Usage:',
      '  mysql-mcp-server [--profile <name>]',
      '  mysql-mcp-server init-config [--profile <name>]',
      '  mysql-mcp-server verify-config [--profile <name>]',
      '  mysql-mcp-server remove-config [--yes]',
      '',
    ].join('\n'),
  );
}

async function askRequired(question: (prompt: string) => Promise<string>, prompt: string, fallback?: string): Promise<string> {
  const answer = (await question(prompt)).trim();
  const value = answer.length === 0 ? fallback : answer;
  if (value === undefined || value.length === 0 || value.includes('\0') || /[\r\n]/u.test(value)) {
    throw new ConfigurationError('configuration setup was canceled because a required value was not provided.');
  }
  return value;
}

async function askOptional(question: (prompt: string) => Promise<string>, prompt: string): Promise<string | undefined> {
  const value = (await question(prompt)).trim();
  if (value.length === 0) return undefined;
  if (value.includes('\0') || /[\r\n]/u.test(value)) {
    throw new ConfigurationError('configuration setup was canceled because a provided value is invalid.');
  }
  return value;
}

function isAffirmative(answer: string): boolean {
  const value = answer.trim().toLowerCase();
  if (value === '' || value === 'n' || value === 'no') return false;
  if (value === 'y' || value === 'yes') return true;
  throw new ConfigurationError('configuration setup was canceled because the TLS choice is invalid.');
}

/** Adds only verified TLS file references; it never reads files or opens a database connection. */
export async function configureVerifiedTlsProfile(question: (prompt: string) => Promise<string>, profile: Record<string, unknown>): Promise<void> {
  if (!isAffirmative(await question('Enable verified TLS for this profile? [y/N]: '))) return;

  const caFile = await askOptional(question, 'TLS CA file [leave blank to use system trust]: ');
  const certFile = await askOptional(question, 'TLS client certificate file [leave blank when not required]: ');
  const tls: Record<string, unknown> = { enabled: true };
  if (caFile !== undefined) tls.caFile = caFile;
  if (certFile !== undefined) {
    tls.certFile = certFile;
    tls.keyFile = await askRequired(question, 'TLS client private key file: ');
  }
  profile.tls = tls;
}

async function askPort(question: (prompt: string) => Promise<string>): Promise<number> {
  const answer = (await question('MySQL port [3306]: ')).trim();
  if (answer.length === 0) return 3306;
  if (!/^\d+$/u.test(answer)) throw new ConfigurationError('configuration setup was canceled because the port is invalid.');
  const port = Number(answer);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new ConfigurationError('configuration setup was canceled because the port is invalid.');
  }
  return port;
}

async function askSecret(input: NodeJS.ReadStream, output: NodeJS.WriteStream): Promise<string> {
  if (typeof input.setRawMode !== 'function') {
    throw new ConfigurationError(
      'configuration setup requires a terminal that can read a hidden password. Use a password environment variable instead.',
    );
  }

  output.write('MySQL password (input hidden): ');
  input.setRawMode(true);
  input.resume();

  return new Promise<string>((resolve, reject) => {
    let value = '';
    const finish = (error?: Error): void => {
      input.off('data', onData);
      input.setRawMode(false);
      output.write('\n');
      if (error !== undefined) reject(error);
      else resolve(value);
    };
    const onData = (chunk: Buffer): void => {
      for (const character of chunk.toString('utf8')) {
        if (character === '\r' || character === '\n') {
          finish();
          return;
        }
        if (character === '\u0003') {
          finish(new ConfigurationError('configuration setup was canceled.'));
          return;
        }
        if (character === '\u0008' || character === '\u007f') {
          value = value.slice(0, -1);
          continue;
        }
        if (character >= ' ') {
          value += character;
          if (value.length > 1_024) {
            finish(new ConfigurationError('configuration setup was canceled because the password is too long.'));
            return;
          }
        }
      }
    };
    input.on('data', onData);
  });
}

function profileDocument(profileName: string, profile: Readonly<Record<string, unknown>>): string {
  return `${JSON.stringify({ version: 1, defaultProfile: profileName, profiles: { [profileName]: profile } }, null, 2)}\n`;
}

export async function initializeLocalProfiles(environment: Environment, io: CliIo, selectedProfile?: string): Promise<void> {
  requireInteractiveTerminal(io, 'init-config');
  const path = localConfigPathForMutation(environment);
  if (existsSync(path)) throw new ConfigurationError('the standard local profile configuration already exists and will not be overwritten.');

  let readline = createInterface({ input: io.input, output: io.output, terminal: true });
  try {
    const profileName =
      selectedProfile ?? (await askRequired((prompt) => readline.question(prompt), `Profile name [${DEFAULT_PROFILE_NAME}]: `, DEFAULT_PROFILE_NAME));
    if (!isValidProfileName(profileName)) throw new ConfigurationError('configuration setup was canceled because the profile name is invalid.');
    const host = await askRequired((prompt) => readline.question(prompt), 'MySQL host: ');
    const port = await askPort((prompt) => readline.question(prompt));
    const database = await askRequired((prompt) => readline.question(prompt), 'MySQL database: ');
    const user = await askRequired((prompt) => readline.question(prompt), 'MySQL user: ');
    const passwordSource = (await readline.question('Password source: [1] environment variable (recommended), [2] store locally: ')).trim();
    const profile: Record<string, unknown> = { host, port, database, user };

    if (passwordSource === '' || passwordSource === '1') {
      const passwordEnv = await askRequired((prompt) => readline.question(prompt), 'Password environment variable: ');
      if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u.test(passwordEnv)) {
        throw new ConfigurationError('configuration setup was canceled because the password environment variable name is invalid.');
      }
      profile.passwordEnv = passwordEnv;
    } else if (passwordSource === '2') {
      readline.close();
      const password = await askSecret(io.input, io.output);
      if (password.length === 0) throw new ConfigurationError('configuration setup was canceled because the password was not provided.');
      profile.password = password;
      readline = createInterface({ input: io.input, output: io.output, terminal: true });
    } else {
      throw new ConfigurationError('configuration setup was canceled because the password source is invalid.');
    }

    await configureVerifiedTlsProfile((prompt) => readline.question(prompt), profile);

    const confirmation = (await readline.question('Write this local configuration now? [y/N]: ')).trim().toLowerCase();
    if (confirmation !== 'y' && confirmation !== 'yes') {
      throw new ConfigurationError('configuration setup was canceled.');
    }

    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, profileDocument(profileName, profile), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    io.output.write('Local MySQL MCP profile configuration created. No database connection was attempted.\n');
  } finally {
    readline.close();
  }
}

export async function verifyLocalProfile(environment: Environment, profile?: string): Promise<void> {
  const resolvedEnvironment = resolveProfileEnvironment({ environment, profile });
  const mysql = createConnectionLayer({ environment: resolvedEnvironment });
  try {
    await mysql.verifyConnection();
  } finally {
    await mysql.close();
  }
}

export async function removeLocalProfiles(environment: Environment, io: CliIo, yes: boolean): Promise<void> {
  const path = localConfigPathForMutation(environment);
  if (!existsSync(path)) {
    io.output.write('No standard local profile configuration exists.\n');
    return;
  }

  if (!yes) {
    requireInteractiveTerminal(io, 'remove-config');
    const readline = createInterface({ input: io.input, output: io.output, terminal: true });
    try {
      const confirmation = (await readline.question('Remove the standard local MySQL MCP profile configuration? [y/N]: ')).trim().toLowerCase();
      if (confirmation !== 'y' && confirmation !== 'yes') {
        io.output.write('Local MySQL MCP profile configuration was not removed.\n');
        return;
      }
    } finally {
      readline.close();
    }
  }

  rmSync(path, { force: false });
  io.output.write('Standard local MySQL MCP profile configuration removed.\n');
}

export async function runCli(arguments_ = process.argv.slice(2), dependencies: CliDependencies = {}): Promise<void> {
  const command = parseCliCommand(arguments_);
  const environment = dependencies.environment ?? process.env;
  const io = dependencies.io ?? { input: process.stdin, output: process.stderr };

  if (command.name === 'help') {
    writeUsage(io.output);
    return;
  }
  if (command.name === 'serve') {
    await (dependencies.startServer ?? startMcpServer)({ environment, profile: command.profile });
    return;
  }
  if (command.name === 'init-config') {
    await (dependencies.initialize ?? initializeLocalProfiles)(environment, io, command.profile);
    return;
  }
  if (command.name === 'verify-config') {
    await (dependencies.verify ?? verifyLocalProfile)(environment, command.profile);
    io.output.write('MySQL MCP profile connectivity verified.\n');
    return;
  }

  if (command.name === 'remove-config') {
    await (dependencies.remove ?? removeLocalProfiles)(environment, io, command.yes);
    return;
  }

  commandError();
}
