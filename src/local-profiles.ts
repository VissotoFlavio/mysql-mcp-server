import { lstatSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

import { ConfigurationError, type Environment } from './config.js';

const PROFILE_DIRECTORY_NAME = '.mysql-mcp-server';
const PROFILE_FILE_NAME = 'profiles.json';
const PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
const RESERVED_PROFILE_NAMES = new Set(['__proto__', 'constructor', 'prototype']);
const PASSWORD_ENVIRONMENT_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u;
const PROFILE_LIMIT = 20;

const DIRECT_CONNECTION_VARIABLES = Object.freeze([
  'MYSQL_HOST',
  'MYSQL_PORT',
  'MYSQL_DATABASE',
  'MYSQL_USER',
  'MYSQL_PASSWORD',
  'MYSQL_POOL_LIMIT',
  'MYSQL_QUEUE_LIMIT',
  'MYSQL_CONNECT_TIMEOUT_MS',
  'MYSQL_QUERY_TIMEOUT_MS',
  'MYSQL_IDLE_TIMEOUT_MS',
  'MYSQL_TLS',
  'MYSQL_TLS_REJECT_UNAUTHORIZED',
  'MYSQL_TLS_CA_FILE',
  'MYSQL_TLS_CERT_FILE',
  'MYSQL_TLS_KEY_FILE',
]);

const REQUIRED_DIRECT_CONNECTION_VARIABLES = Object.freeze(['MYSQL_HOST', 'MYSQL_DATABASE', 'MYSQL_USER', 'MYSQL_PASSWORD']);

export interface LocalProfileTls {
  readonly enabled?: boolean;
  readonly caFile?: string;
  readonly certFile?: string;
  readonly keyFile?: string;
}

export interface LocalProfile {
  readonly host: string;
  readonly port?: number;
  readonly database: string;
  readonly user: string;
  readonly password?: string;
  readonly passwordEnv?: string;
  readonly poolLimit?: number;
  readonly queueLimit?: number;
  readonly connectTimeoutMs?: number;
  readonly queryTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
  readonly tls?: LocalProfileTls;
}

interface LocalProfilesDocument {
  readonly version: 1;
  readonly defaultProfile: string;
  readonly profiles: Readonly<Record<string, LocalProfile>>;
}

interface ProfileFileStats {
  isFile(): boolean;
  isSymbolicLink(): boolean;
  readonly mode: number;
}

export interface ProfileResolutionDependencies {
  readonly homeDirectory?: string;
  readonly platform?: NodeJS.Platform;
  readonly readFile?: (path: string, encoding: BufferEncoding) => string;
  readonly lstat?: (path: string) => ProfileFileStats;
}

export interface ResolveProfileEnvironmentOptions extends ProfileResolutionDependencies {
  readonly environment?: Environment;
  readonly profile?: string;
}

function configurationError(message: string): ConfigurationError {
  return new ConfigurationError(message);
}

function validProfileName(name: string): boolean {
  return PROFILE_NAME.test(name) && !RESERVED_PROFILE_NAMES.has(name);
}

function invalidProfileConfiguration(): never {
  throw configurationError('local profile configuration is invalid.');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireExactKeys(value: Record<string, unknown>, allowed: readonly string[]): void {
  if (Object.keys(value).some((key) => !allowed.includes(key))) invalidProfileConfiguration();
}

function readString(value: unknown, { secret = false }: Readonly<{ secret?: boolean }> = {}): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 1_024 || value.includes('\0') || (!secret && /[\r\n]/u.test(value))) {
    invalidProfileConfiguration();
  }

  if (secret) return value;
  const trimmed = value.trim();
  if (trimmed.length === 0) invalidProfileConfiguration();
  return trimmed;
}

function readOptionalString(value: unknown, options: Readonly<{ secret?: boolean }> = {}): string | undefined {
  if (value === undefined) return undefined;
  return readString(value, options);
}

function readOptionalNumber(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) invalidProfileConfiguration();
  return value;
}

function parseTls(value: unknown): LocalProfileTls | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) invalidProfileConfiguration();
  requireExactKeys(value, ['enabled', 'caFile', 'certFile', 'keyFile']);

  const enabled = value.enabled;
  if (enabled !== undefined && typeof enabled !== 'boolean') invalidProfileConfiguration();
  const tls = {
    enabled,
    caFile: readOptionalString(value.caFile),
    certFile: readOptionalString(value.certFile),
    keyFile: readOptionalString(value.keyFile),
  };

  if (tls.enabled !== true && (tls.caFile !== undefined || tls.certFile !== undefined || tls.keyFile !== undefined)) {
    invalidProfileConfiguration();
  }
  if ((tls.certFile === undefined) !== (tls.keyFile === undefined)) invalidProfileConfiguration();

  return Object.freeze(tls);
}

function parseProfile(value: unknown): LocalProfile {
  if (!isPlainObject(value)) invalidProfileConfiguration();
  requireExactKeys(value, [
    'host',
    'port',
    'database',
    'user',
    'password',
    'passwordEnv',
    'poolLimit',
    'queueLimit',
    'connectTimeoutMs',
    'queryTimeoutMs',
    'idleTimeoutMs',
    'tls',
  ]);

  const password = readOptionalString(value.password, { secret: true });
  const passwordEnv = readOptionalString(value.passwordEnv);
  if ((password === undefined) === (passwordEnv === undefined) || (passwordEnv !== undefined && !PASSWORD_ENVIRONMENT_NAME.test(passwordEnv))) {
    invalidProfileConfiguration();
  }

  return Object.freeze({
    host: readString(value.host),
    port: readOptionalNumber(value.port),
    database: readString(value.database),
    user: readString(value.user),
    password,
    passwordEnv,
    poolLimit: readOptionalNumber(value.poolLimit),
    queueLimit: readOptionalNumber(value.queueLimit),
    connectTimeoutMs: readOptionalNumber(value.connectTimeoutMs),
    queryTimeoutMs: readOptionalNumber(value.queryTimeoutMs),
    idleTimeoutMs: readOptionalNumber(value.idleTimeoutMs),
    tls: parseTls(value.tls),
  });
}

function parseProfilesDocument(raw: string): LocalProfilesDocument {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return invalidProfileConfiguration();
  }

  if (!isPlainObject(parsed)) invalidProfileConfiguration();
  requireExactKeys(parsed, ['version', 'defaultProfile', 'profiles']);
  if (parsed.version !== 1 || !isPlainObject(parsed.profiles)) invalidProfileConfiguration();

  const defaultProfile = readString(parsed.defaultProfile);
  if (!validProfileName(defaultProfile)) invalidProfileConfiguration();
  const profiles = Object.entries(parsed.profiles);
  if (profiles.length === 0 || profiles.length > PROFILE_LIMIT) invalidProfileConfiguration();

  const normalizedProfiles = Object.create(null) as Record<string, LocalProfile>;
  for (const [name, profile] of profiles) {
    if (!validProfileName(name)) invalidProfileConfiguration();
    normalizedProfiles[name] = parseProfile(profile);
  }

  if (!Object.hasOwn(normalizedProfiles, defaultProfile)) invalidProfileConfiguration();
  return Object.freeze({ version: 1, defaultProfile, profiles: Object.freeze(normalizedProfiles) });
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !Object.hasOwn(error, 'code')) return undefined;
  const value = (error as Readonly<{ code?: unknown }>).code;
  return typeof value === 'string' ? value : undefined;
}

function assertProfileFileSecurity(path: string, lstat: (path: string) => ProfileFileStats, platform: NodeJS.Platform): void {
  const stats = lstat(path);

  if (!stats.isFile() || stats.isSymbolicLink()) invalidProfileConfiguration();
  if (platform !== 'win32' && (stats.mode & 0o077) !== 0) {
    throw configurationError('local profile configuration must not be accessible by group or other users.');
  }
}

function directConnectionIsConfigured(environment: Environment): boolean {
  return DIRECT_CONNECTION_VARIABLES.some((name) => environment[name] !== undefined);
}

function assertCompleteDirectConnection(environment: Environment): void {
  if (
    REQUIRED_DIRECT_CONNECTION_VARIABLES.some((name) => {
      const value = environment[name];
      return typeof value !== 'string' || value.length === 0;
    })
  ) {
    throw configurationError(
      'when any MySQL connection environment setting is provided, MYSQL_HOST, MYSQL_DATABASE, MYSQL_USER, and MYSQL_PASSWORD must all be set; local profiles cannot be combined with connection environment settings.',
    );
  }
}

function profileToEnvironment(profile: LocalProfile, environment: Environment): Environment {
  const password = profile.password ?? environment[profile.passwordEnv ?? ''];
  if (typeof password !== 'string' || password.length === 0) {
    throw configurationError('the selected local profile password source is unavailable.');
  }

  return Object.freeze({
    ...environment,
    MYSQL_HOST: profile.host,
    MYSQL_PORT: profile.port === undefined ? undefined : String(profile.port),
    MYSQL_DATABASE: profile.database,
    MYSQL_USER: profile.user,
    MYSQL_PASSWORD: password,
    MYSQL_POOL_LIMIT: profile.poolLimit === undefined ? undefined : String(profile.poolLimit),
    MYSQL_QUEUE_LIMIT: profile.queueLimit === undefined ? undefined : String(profile.queueLimit),
    MYSQL_CONNECT_TIMEOUT_MS: profile.connectTimeoutMs === undefined ? undefined : String(profile.connectTimeoutMs),
    MYSQL_QUERY_TIMEOUT_MS: profile.queryTimeoutMs === undefined ? undefined : String(profile.queryTimeoutMs),
    MYSQL_IDLE_TIMEOUT_MS: profile.idleTimeoutMs === undefined ? undefined : String(profile.idleTimeoutMs),
    MYSQL_TLS: profile.tls?.enabled === undefined ? undefined : String(profile.tls.enabled),
    MYSQL_TLS_CA_FILE: profile.tls?.caFile,
    MYSQL_TLS_CERT_FILE: profile.tls?.certFile,
    MYSQL_TLS_KEY_FILE: profile.tls?.keyFile,
  });
}

export function defaultLocalProfilesPath(homeDirectory = homedir()): string {
  return join(homeDirectory, PROFILE_DIRECTORY_NAME, PROFILE_FILE_NAME);
}

export function isValidProfileName(name: string): boolean {
  return validProfileName(name);
}

export function resolveLocalProfilesPath(environment: Environment = process.env, homeDirectory = homedir()): string {
  const configuredPath = environment.MYSQL_MCP_CONFIG_FILE;
  if (configuredPath === undefined) return defaultLocalProfilesPath(homeDirectory);
  if (
    typeof configuredPath !== 'string' ||
    configuredPath.length === 0 ||
    configuredPath.includes('\0') ||
    /[\r\n]/u.test(configuredPath) ||
    !isAbsolute(configuredPath)
  ) {
    throw configurationError('MYSQL_MCP_CONFIG_FILE must be an absolute local file path when provided.');
  }

  return configuredPath;
}

export function resolveProfileEnvironment(options: ResolveProfileEnvironmentOptions = {}): Environment {
  const environment = options.environment ?? process.env;
  if (!environment || typeof environment !== 'object') throw configurationError('environment must be an object.');
  if (directConnectionIsConfigured(environment)) {
    assertCompleteDirectConnection(environment);
    return environment;
  }

  const path = resolveLocalProfilesPath(environment, options.homeDirectory);
  const readFile = options.readFile ?? (readFileSync as (path: string, encoding: BufferEncoding) => string);
  const lstat = options.lstat ?? (lstatSync as (path: string) => ProfileFileStats);
  const platform = options.platform ?? process.platform;
  let document: LocalProfilesDocument;

  try {
    assertProfileFileSecurity(path, lstat, platform);
    document = parseProfilesDocument(readFile(path, 'utf8'));
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      throw configurationError(
        'local profile configuration is required. Run `mysql-mcp-server init-config` in an interactive terminal, or provide the complete direct MySQL connection environment.',
      );
    }
    if (error instanceof ConfigurationError) throw error;
    throw configurationError('local profile configuration could not be read.');
  }

  const profileName = options.profile ?? document.defaultProfile;
  if (typeof profileName !== 'string' || !validProfileName(profileName) || !Object.hasOwn(document.profiles, profileName)) {
    throw configurationError('the selected local profile does not exist.');
  }

  return profileToEnvironment(document.profiles[profileName], environment);
}
