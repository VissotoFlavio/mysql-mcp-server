import type { ExecuteValues } from 'mysql2';
import mysql, { type Pool, type PoolConnection, type PoolOptions, type QueryResult, type QueryValues } from 'mysql2/promise';

import { loadConnectionConfig, type ConnectionConfig, type Environment, type ReadFile } from '../config.js';
import {
  MigrationAdministrationDriverError,
  MigrationAdministrationExecutionError,
  MigrationAdministrationInputError,
} from '../migration-administration.js';
import { checkSql, normalizeCheck, type CheckOperation } from '../tools/add-check-constraint-input.js';
import { normalizeAlterTableAddColumnInput, type AlterTableAddColumnInput } from '../tools/alter-table-add-column-input.js';
import { normalizeAlterTableAddForeignKeyInput, type AlterTableAddForeignKeyInput } from '../tools/alter-table-add-foreign-key-input.js';
import { normalizeAlterTableDropColumnInput, type AlterTableDropColumnInput } from '../tools/alter-table-drop-column-input.js';
import { normalizeAlterTableDropForeignKeyInput, type AlterTableDropForeignKeyInput } from '../tools/alter-table-drop-foreign-key-input.js';
import { normalizeAlterTableModifyColumnInput, type AlterTableModifyColumnInput } from '../tools/alter-table-modify-column-input.js';
import { normalizeAlterTableRenameColumnInput, type AlterTableRenameColumnInput } from '../tools/alter-table-rename-column-input.js';
import { normalizeSetBinaryLogTrustInput, type SetBinaryLogTrustInput } from '../tools/binary-log-trust-input.js';
import { normalizeCreateAppendOnlyTriggerInput, type CreateAppendOnlyTriggerInput } from '../tools/create-append-only-trigger-input.js';
import { normalizeCreateIndexInput, type CreateIndexInput } from '../tools/create-index-input.js';
import { normalizeCreateMigrationPrincipalInput, type CreateMigrationPrincipalInput } from '../tools/create-migration-principal-input.js';
import { normalizeCreateSchemaInput, type CreateSchemaInput } from '../tools/create-schema-input.js';
import { normalizeCreateTableInput, type CreateTableInput } from '../tools/create-table-input.js';
import { normalizeCreateUniqueIndexInput, type CreateUniqueIndexInput } from '../tools/create-unique-index-input.js';
import { normalizeCreateViewInput, type CreateViewInput } from '../tools/create-view-input.js';
import { MAX_DML_ROWS } from '../tools/dml-input.js';
import { normalizeDropIndexInput, type DropIndexInput } from '../tools/drop-index-input.js';
import { normalizeDropSchemaInput, type DropSchemaInput } from '../tools/drop-schema-input.js';
import { normalizeDropTableInput, type DropTableInput } from '../tools/drop-table-input.js';
import { normalizeDropViewInput, type DropViewInput } from '../tools/drop-view-input.js';
import { normalizeGrantMigrationPrivilegesInput, type GrantMigrationPrivilegesInput } from '../tools/grant-migration-privileges-input.js';
import { normalizeRenameTableInput, type RenameTableInput } from '../tools/rename-table-input.js';
import { normalizeRevokeMigrationPrivilegesInput, type RevokeMigrationPrivilegesInput } from '../tools/revoke-migration-privileges-input.js';
import { normalizeTruncateTableInput, type TruncateTableInput } from '../tools/truncate-table-input.js';

import { executeApprovedSql } from './approved-sql.js';
import { buildSetBinaryLogTrustStatement } from './binary-log-trust-builder.js';
import { checkMetadata, CheckMetadataError } from './check-metadata.js';
import type { DdlAuditAttempt, DdlAuditWriter } from './ddl-audit.js';
import {
  buildAlterTableAddColumnStatement,
  buildAlterTableAddForeignKeyStatement,
  buildAlterTableModifyColumnStatement,
  buildAlterTableRenameColumnStatement,
  buildCreateIndexStatement,
  buildCreateSchemaStatement,
  buildCreateTableStatement,
  buildCreateViewStatement,
  buildCreateUniqueIndexStatement,
  buildDropIndexStatement,
  buildDropTableStatement,
  buildDropSchemaStatement,
  buildDropViewStatement,
  buildAlterTableDropForeignKeyStatement,
  buildAlterTableDropColumnStatement,
  buildRenameTableStatement,
  buildTruncateTableStatement,
} from './ddl-builder.js';
import { sanitizeDdlDriverCode } from './ddl-error-codes.js';
import type { DmlAuditAttempt, DmlAuditRequest, DmlAuditWriter } from './dml-audit.js';
import {
  buildDeleteStatement,
  buildInsertStatement,
  buildUpsertStatement,
  type UpsertDmlBuilderInput,
  buildUpdateStatement,
  MAX_DML_LIMIT,
  type DeleteDmlBuilderInput,
  type InsertDmlBuilderInput,
  type UpdateDmlBuilderInput,
} from './dml-builder.js';
import { sanitizeDmlDriverCode } from './dml-error-codes.js';
import { validateDropSchemaMetadata, verifyDropSchemaMetadata } from './metadata.js';
import { buildGrantMigrationPrivilegesStatement, buildRevokeMigrationPrivilegesStatement } from './migration-grant-builder.js';
import { buildCreateMigrationPrincipalStatement } from './migration-principal-builder.js';
import { buildCreateAppendOnlyTriggerStatement } from './migration-trigger-builder.js';
import {
  assertAlterTableAddColumnSql,
  assertAlterTableAddForeignKeySql,
  assertAlterTableModifyColumnSql,
  assertAlterTableRenameColumnSql,
  assertCreateIndexSql,
  assertCreateAppendOnlyTriggerSql,
  assertCreateMigrationPrincipalSql,
  assertCreateSchemaSql,
  assertCreateUniqueIndexSql,
  assertDropIndexSql,
  assertDropTableSql,
  assertDropSchemaSql,
  assertDropViewSql,
  assertAlterTableDropForeignKeySql,
  assertAlterTableDropColumnSql,
  assertCreateTableSql,
  assertCreateViewSql,
  assertRenameTableSql,
  assertTruncateTableSql,
  assertDmlSql,
  assertGrantMigrationPrivilegesSql,
  assertRevokeMigrationPrivilegesSql,
  assertSetBinaryLogTrustSql,
  DdlPolicyError,
  DmlPolicyError,
  MigrationAdministrationPolicyError,
  assertReadOnlySql,
} from './sql-policy.js';

export class ConnectionError extends Error {
  readonly code: string = 'MYSQL_CONNECTION_FAILED';
  readonly submitted: boolean;

  constructor(message: string, submitted = false) {
    super(message);
    this.name = 'ConnectionError';
    this.submitted = submitted;
  }
}

export type VerifyConfigConnectionCode =
  'MYSQL_CONNECTION_TLS_FAILED' | 'MYSQL_CONNECTION_AUTHENTICATION_FAILED' | 'MYSQL_CONNECTION_NETWORK_FAILED' | 'MYSQL_CONNECTION_FAILED';

const VERIFY_CONFIG_CONNECTION_MESSAGES: Readonly<Record<VerifyConfigConnectionCode, string>> = Object.freeze({
  MYSQL_CONNECTION_TLS_FAILED: 'TLS negotiation or verification failed. Verify trusted TLS material and the server identity.',
  MYSQL_CONNECTION_AUTHENTICATION_FAILED: 'MySQL authentication failed. Verify credentials and server authentication requirements.',
  MYSQL_CONNECTION_NETWORK_FAILED: 'MySQL network connection failed. Verify reachability and service availability.',
  MYSQL_CONNECTION_FAILED: 'Unable to connect to MySQL. Check the externally supplied MySQL configuration and network access.',
});

/** A redacted, stable connectivity diagnostic intended only for `verify-config`. */
export class VerifyConfigConnectionError extends ConnectionError {
  readonly code: VerifyConfigConnectionCode;

  constructor(code: VerifyConfigConnectionCode) {
    super(`[${code}] ${VERIFY_CONFIG_CONNECTION_MESSAGES[code]}`);
    this.name = 'VerifyConfigConnectionError';
    this.code = code;
  }
}

export class QueryTimeoutError extends ConnectionError {
  readonly code = 'MYSQL_QUERY_TIMEOUT';

  constructor(submitted = false) {
    super('MySQL query timed out.', submitted);
    this.name = 'QueryTimeoutError';
  }
}

export type ReadOnlyQueryErrorCode = 'MYSQL_QUERY_AUTHORIZATION_DENIED' | 'MYSQL_QUERY_CONNECTION_FAILED' | 'MYSQL_QUERY_EXECUTION_FAILED';

/** A redacted, stable read-only query execution classification. */
export class ReadOnlyQueryError extends ConnectionError {
  readonly code: ReadOnlyQueryErrorCode;

  constructor(code: ReadOnlyQueryErrorCode) {
    super('Unable to execute the read-only query.');
    this.name = 'ReadOnlyQueryError';
    this.code = code;
  }
}

/** @internal Carries only an allowlisted MySQL classification, never driver text. */
export class DmlDriverError extends ConnectionError {
  readonly driverCode: string | undefined;

  constructor(driverCode: string | undefined, submitted = false) {
    super('Unable to execute the DML statement.', submitted);
    this.name = 'DmlDriverError';
    this.driverCode = driverCode;
  }
}

/** @internal Carries only an allowlisted MySQL classification, never driver text. */
export class DdlDriverError extends ConnectionError {
  readonly driverCode: string | undefined;

  constructor(driverCode: string | undefined, submitted = false) {
    super('Unable to execute the CREATE TABLE statement.', submitted);
    this.name = 'DdlDriverError';
    this.driverCode = driverCode;
  }
}

export class DmlResultError extends ConnectionError {
  readonly code = 'MYSQL_DML_RESULT_INVALID';

  constructor() {
    super('The DML result was invalid.', true);
    this.name = 'DmlResultError';
  }
}

export class DdlResultError extends ConnectionError {
  readonly code = 'MYSQL_DDL_RESULT_INVALID';

  constructor() {
    super('The CREATE TABLE result was invalid.', true);
    this.name = 'DdlResultError';
  }
}

function safeInstanceOf(value: unknown, constructor: { [Symbol.hasInstance](value: unknown): boolean }): boolean {
  try {
    return constructor[Symbol.hasInstance](value);
  } catch {
    return false;
  }
}

export function wasDmlSubmitted(error: unknown): boolean {
  try {
    return safeInstanceOf(error, ConnectionError) && (error as ConnectionError).submitted === true;
  } catch {
    return false;
  }
}

/** Indicates whether a controlled DDL request may have reached MySQL. */
export function wasDdlSubmitted(error: unknown): boolean {
  return wasDmlSubmitted(error);
}

const MYSQL_BIGINT_UNSIGNED_MAX = 18446744073709551615n;
const MYSQL_BIGINT_SIGNED_MIN = -9223372036854775808n;

const VERIFY_CONFIG_TLS_CODES = new Set([
  'HANDSHAKE_NO_SSL_SUPPORT',
  'HANDSHAKE_SSL_ERROR',
  'ERR_SSL_WRONG_VERSION_NUMBER',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'ER_SECURE_TRANSPORT_REQUIRED',
  '3159',
]);

const VERIFY_CONFIG_AUTHENTICATION_CODES = new Set([
  'ER_ACCESS_DENIED_ERROR',
  'ER_DBACCESS_DENIED_ERROR',
  'ER_NOT_SUPPORTED_AUTH_MODE',
  'AUTH_SWITCH_PLUGIN_ERROR',
  '1044',
  '1045',
  '1251',
]);

const VERIFY_CONFIG_NETWORK_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENOTFOUND',
  'ETIMEDOUT',
  'PROTOCOL_CONNECTION_LOST',
]);

const READ_ONLY_QUERY_AUTHORIZATION_CODES = new Set([
  'ER_ACCESS_DENIED_ERROR',
  'ER_DBACCESS_DENIED_ERROR',
  'ER_TABLEACCESS_DENIED_ERROR',
  'ER_COLUMNACCESS_DENIED_ERROR',
  'ER_SPECIFIC_ACCESS_DENIED_ERROR',
  '1044',
  '1045',
  '1142',
  '1143',
  '1227',
]);

function safeVerifyConfigDriverCodes(error: unknown): readonly string[] {
  try {
    if (typeof error !== 'object' || error === null) return [];
    const codes: string[] = [];
    for (const key of ['code', 'errno']) {
      if (!Object.hasOwn(error, key)) continue;
      const value = (error as Record<string, unknown>)[key];
      if (typeof value === 'string') codes.push(value);
      else if (typeof value === 'number' && Number.isSafeInteger(value)) codes.push(String(value));
    }
    return codes;
  } catch {
    /* safe fallback */
  }
  return [];
}

function hasDriverCode(error: unknown, codes: ReadonlySet<string>): boolean {
  return safeVerifyConfigDriverCodes(error).some((code) => codes.has(code));
}

function verifyConfigConnectionCode(error: unknown): VerifyConfigConnectionCode {
  const driverCodes = safeVerifyConfigDriverCodes(error);
  if (driverCodes.some((code) => VERIFY_CONFIG_TLS_CODES.has(code))) return 'MYSQL_CONNECTION_TLS_FAILED';
  if (driverCodes.some((code) => VERIFY_CONFIG_AUTHENTICATION_CODES.has(code))) return 'MYSQL_CONNECTION_AUTHENTICATION_FAILED';
  if (driverCodes.some((code) => VERIFY_CONFIG_NETWORK_CODES.has(code))) return 'MYSQL_CONNECTION_NETWORK_FAILED';
  return 'MYSQL_CONNECTION_FAILED';
}

function safeDriverCode(error: unknown): string | undefined {
  try {
    if (typeof error !== 'object' || error === null) {
      return undefined;
    }
    for (const key of ['code', 'errno']) {
      try {
        if (!Object.hasOwn(error, key)) continue;
        const sanitized = sanitizeDmlDriverCode((error as Record<string, unknown>)[key]);
        if (sanitized !== undefined) return sanitized;
      } catch {
        continue;
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function safeDdlDriverCode(error: unknown): string | undefined {
  try {
    if (typeof error !== 'object' || error === null) return undefined;
    for (const key of ['code', 'errno']) {
      try {
        if (!Object.hasOwn(error, key)) continue;
        const sanitized = sanitizeDdlDriverCode((error as Record<string, unknown>)[key]);
        if (sanitized !== undefined) return sanitized;
      } catch {
        continue;
      }
    }
  } catch {
    /* safe fallback */
  }
  return undefined;
}

function safeMigrationAdministrationDriverCode(error: unknown): string | undefined {
  try {
    if (typeof error !== 'object' || error === null) return undefined;
    for (const key of ['code', 'errno']) {
      if (!Object.hasOwn(error, key)) continue;
      const code = String((error as Record<string, unknown>)[key]);
      if (
        [
          'ER_ACCESS_DENIED_ERROR',
          'ER_DBACCESS_DENIED_ERROR',
          'ER_TABLEACCESS_DENIED_ERROR',
          'ER_SPECIFIC_ACCESS_DENIED_ERROR',
          '1044',
          '1045',
          '1142',
          '1227',
          'ER_CANNOT_USER',
          'ER_NONEXISTING_GRANT',
          '1396',
          '1141',
        ].includes(code)
      )
        return code;
    }
  } catch {
    /* safe fallback */
  }
  return undefined;
}

export interface PoolFactory {
  createPool(options: PoolOptions): Pool;
}

function isQueryTimeout(error: unknown): boolean {
  try {
    if (typeof error !== 'object' || error === null || !Object.hasOwn(error, 'code')) return false;
    const code = (error as Record<string, unknown>).code;
    return code === 'PROTOCOL_SEQUENCE_TIMEOUT' || code === 'ETIMEDOUT';
  } catch {
    return false;
  }
}

function isTransportLoss(error: unknown): boolean {
  try {
    if (typeof error !== 'object' || error === null || !Object.hasOwn(error, 'code')) return false;
    const code = (error as Record<string, unknown>).code;
    return (
      code === 'PROTOCOL_CONNECTION_LOST' ||
      code === 'ECONNRESET' ||
      code === 'ECONNREFUSED' ||
      code === 'EPIPE' ||
      code === 'ENETUNREACH' ||
      code === 'EHOSTUNREACH'
    );
  } catch {
    return false;
  }
}

function normalizeDmlCount(value: unknown, maximum: number | bigint = BigInt(Number.MAX_SAFE_INTEGER)): number {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= Number(maximum)) return value;
  if (typeof value === 'bigint' && value >= 0n && value <= BigInt(maximum)) return Number(value);
  throw new DmlResultError();
}

export function normalizeDmlInsertId(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
  if (typeof value === 'bigint' && value >= 0n && value <= MYSQL_BIGINT_UNSIGNED_MAX) return value.toString();
  if (typeof value === 'string') {
    if (value.length > 20) throw new DmlResultError();
    if (/^(0|[1-9][0-9]*)$/.test(value)) {
      const normalized = BigInt(value);
      if (normalized <= MYSQL_BIGINT_UNSIGNED_MAX) return value;
    } else if (/^-[1-9][0-9]*$/.test(value)) {
      const normalized = BigInt(value);
      if (normalized >= MYSQL_BIGINT_SIGNED_MIN) return ((1n << 64n) + normalized).toString();
    }
  }
  throw new DmlResultError();
}

type NormalizedInsertResult = Readonly<{
  affectedRows: number;
  warningStatus: number;
  insertId: string | null;
}>;

function normalizeInsertResult(result: unknown, maximum = MAX_DML_ROWS): NormalizedInsertResult {
  try {
    if (typeof result !== 'object' || result === null || !Object.hasOwn(result, 'affectedRows') || !Object.hasOwn(result, 'warningStatus')) {
      throw new DmlResultError();
    }
    const affectedRows = (result as Record<string, unknown>).affectedRows;
    const warningStatus = (result as Record<string, unknown>).warningStatus;
    if (
      typeof affectedRows !== 'number' ||
      !Number.isSafeInteger(affectedRows) ||
      affectedRows < 0 ||
      affectedRows > maximum ||
      typeof warningStatus !== 'number' ||
      !Number.isSafeInteger(warningStatus) ||
      warningStatus < 0
    ) {
      throw new DmlResultError();
    }
    return Object.freeze({
      affectedRows,
      warningStatus,
      insertId: normalizeDmlInsertId((result as Record<string, unknown>).insertId),
    });
  } catch (error) {
    if (safeInstanceOf(error, DmlResultError)) throw error;
    throw new DmlResultError();
  }
}

type NormalizedUpdateResult = Readonly<{
  affectedRows: number;
  changedRows: number;
  warningStatus: number;
}>;

function normalizeUpdateResult(result: unknown): NormalizedUpdateResult {
  try {
    if (
      typeof result !== 'object' ||
      result === null ||
      !Object.hasOwn(result, 'affectedRows') ||
      !Object.hasOwn(result, 'changedRows') ||
      !Object.hasOwn(result, 'warningStatus')
    ) {
      throw new DmlResultError();
    }
    const record = result as Record<string, unknown>;
    const affectedRows = normalizeDmlCount(record.affectedRows, MAX_DML_LIMIT);
    const changedRows = normalizeDmlCount(record.changedRows, MAX_DML_LIMIT);
    const warningStatus = normalizeDmlCount(record.warningStatus);
    if (changedRows > affectedRows) throw new DmlResultError();
    return Object.freeze({ affectedRows, changedRows, warningStatus });
  } catch (error) {
    if (safeInstanceOf(error, DmlResultError)) throw error;
    throw new DmlResultError();
  }
}

export type CreateTableExecutionResult = Readonly<{
  warningStatus: number;
}>;

function normalizeCreateTableResult(result: unknown, expectedAffectedRows: number | undefined): CreateTableExecutionResult {
  try {
    if (typeof result !== 'object' || result === null || !Object.hasOwn(result, 'affectedRows') || !Object.hasOwn(result, 'warningStatus')) {
      throw new DdlResultError();
    }
    const record = result as Record<string, unknown>;
    if (
      typeof record.affectedRows !== 'number' ||
      !Number.isSafeInteger(record.affectedRows) ||
      record.affectedRows < 0 ||
      (expectedAffectedRows !== undefined && record.affectedRows !== expectedAffectedRows) ||
      typeof record.warningStatus !== 'number' ||
      !Number.isSafeInteger(record.warningStatus) ||
      record.warningStatus < 0
    ) {
      throw new DdlResultError();
    }
    return Object.freeze({ warningStatus: record.warningStatus });
  } catch (error) {
    if (safeInstanceOf(error, DdlResultError)) throw error;
    throw new DdlResultError();
  }
}

declare const dmlStatementBrand: unique symbol;
declare const createTableStatementBrand: unique symbol;
declare const createSchemaStatementBrand: unique symbol;
declare const createViewStatementBrand: unique symbol;
declare const createIndexStatementBrand: unique symbol;
declare const createUniqueIndexStatementBrand: unique symbol;
declare const dropIndexStatementBrand: unique symbol;
declare const dropTableStatementBrand: unique symbol;
declare const dropSchemaStatementBrand: unique symbol;
declare const truncateTableStatementBrand: unique symbol;
declare const dropViewStatementBrand: unique symbol;
declare const checkStatementBrand: unique symbol;
type CheckStatement = { readonly [checkStatementBrand]: true };
declare const alterTableDropForeignKeyStatementBrand: unique symbol;
declare const alterTableDropColumnStatementBrand: unique symbol;
declare const alterTableAddColumnStatementBrand: unique symbol;
declare const alterTableAddForeignKeyStatementBrand: unique symbol;
declare const alterTableModifyColumnStatementBrand: unique symbol;
declare const alterTableRenameColumnStatementBrand: unique symbol;
declare const renameTableStatementBrand: unique symbol;
declare const createAppendOnlyTriggerStatementBrand: unique symbol;
declare const createMigrationPrincipalStatementBrand: unique symbol;
declare const grantMigrationPrivilegesStatementBrand: unique symbol;
declare const revokeMigrationPrivilegesStatementBrand: unique symbol;
declare const setBinaryLogTrustStatementBrand: unique symbol;

export interface DmlStatement {
  readonly [dmlStatementBrand]: true;
}

export interface CreateTableStatement {
  readonly [createTableStatementBrand]: true;
}
export interface CreateSchemaStatement {
  readonly [createSchemaStatementBrand]: true;
}
export interface CreateViewStatement {
  readonly [createViewStatementBrand]: true;
}
export interface CreateIndexStatement {
  readonly [createIndexStatementBrand]: true;
}
export interface CreateUniqueIndexStatement {
  readonly [createUniqueIndexStatementBrand]: true;
}
export interface DropIndexStatement {
  readonly [dropIndexStatementBrand]: true;
}
export interface DropTableStatement {
  readonly [dropTableStatementBrand]: true;
}
export interface DropSchemaStatement {
  readonly [dropSchemaStatementBrand]: true;
}
export interface TruncateTableStatement {
  readonly [truncateTableStatementBrand]: true;
}
export interface DropViewStatement {
  readonly [dropViewStatementBrand]: true;
}
export interface AlterTableDropForeignKeyStatement {
  readonly [alterTableDropForeignKeyStatementBrand]: true;
}
export interface AlterTableDropColumnStatement {
  readonly [alterTableDropColumnStatementBrand]: true;
}
export interface AlterTableAddColumnStatement {
  readonly [alterTableAddColumnStatementBrand]: true;
}
export interface AlterTableAddForeignKeyStatement {
  readonly [alterTableAddForeignKeyStatementBrand]: true;
}
export interface AlterTableModifyColumnStatement {
  readonly [alterTableModifyColumnStatementBrand]: true;
}
export interface AlterTableRenameColumnStatement {
  readonly [alterTableRenameColumnStatementBrand]: true;
}
export interface RenameTableStatement {
  readonly [renameTableStatementBrand]: true;
}
export interface CreateAppendOnlyTriggerStatement {
  readonly [createAppendOnlyTriggerStatementBrand]: true;
}
export interface CreateMigrationPrincipalStatement {
  readonly [createMigrationPrincipalStatementBrand]: true;
}
export interface GrantMigrationPrivilegesStatement {
  readonly [grantMigrationPrivilegesStatementBrand]: true;
}
export interface RevokeMigrationPrivilegesStatement {
  readonly [revokeMigrationPrivilegesStatementBrand]: true;
}
export interface SetBinaryLogTrustStatement {
  readonly [setBinaryLogTrustStatementBrand]: true;
}

export interface DmlConnectionLayer {
  executeDml<T extends QueryResult>(statement: DmlStatement): Promise<[T, import('mysql2').FieldPacket[]]>;
  executeDmlWithOperationId<T extends QueryResult>(statement: DmlStatement): Promise<[T, import('mysql2').FieldPacket[], string]>;
}

export type DdlPreflight = (connection: ConnectionLayer) => Promise<void>;

export interface DdlConnectionLayer {
  executeCheckConstraint(operation: CheckOperation, input: ReturnType<typeof normalizeCheck>): Promise<readonly [CreateTableExecutionResult, string]>;
  executeCreateSchema(statement: CreateSchemaStatement): Promise<CreateTableExecutionResult>;
  executeCreateSchemaWithOperationId(statement: CreateSchemaStatement): Promise<readonly [CreateTableExecutionResult, string]>;
  executeCreateTable(statement: CreateTableStatement): Promise<CreateTableExecutionResult>;
  executeCreateTableWithOperationId(statement: CreateTableStatement): Promise<readonly [CreateTableExecutionResult, string]>;
  executeCreateView(statement: CreateViewStatement): Promise<CreateTableExecutionResult>;
  executeCreateViewWithOperationId(statement: CreateViewStatement): Promise<readonly [CreateTableExecutionResult, string]>;
  executeCreateIndex(statement: CreateIndexStatement): Promise<CreateTableExecutionResult>;
  executeCreateIndexWithOperationId(statement: CreateIndexStatement): Promise<readonly [CreateTableExecutionResult, string]>;
  executeCreateUniqueIndex(statement: CreateUniqueIndexStatement): Promise<CreateTableExecutionResult>;
  executeCreateUniqueIndexWithOperationId(statement: CreateUniqueIndexStatement): Promise<readonly [CreateTableExecutionResult, string]>;
  executeDropIndex(statement: DropIndexStatement): Promise<CreateTableExecutionResult>;
  executeDropIndexWithOperationId(
    statement: DropIndexStatement,
    verify?: () => Promise<void>,
  ): Promise<readonly [CreateTableExecutionResult, string]>;
  executeDropTable(statement: DropTableStatement): Promise<CreateTableExecutionResult>;
  executeDropTableWithOperationId(
    statement: DropTableStatement,
    verify?: () => Promise<void>,
    preflight?: (connection: ConnectionLayer) => Promise<void>,
  ): Promise<readonly [CreateTableExecutionResult, string]>;
  executeDropSchema(statement: DropSchemaStatement): Promise<CreateTableExecutionResult>;
  executeDropSchemaWithOperationId(statement: DropSchemaStatement): Promise<readonly [CreateTableExecutionResult, string]>;
  executeTruncateTable(statement: TruncateTableStatement): Promise<CreateTableExecutionResult>;
  executeTruncateTableWithOperationId(
    statement: TruncateTableStatement,
    verify?: () => Promise<void>,
    preflight?: (connection: ConnectionLayer) => Promise<void>,
  ): Promise<readonly [CreateTableExecutionResult, string]>;
  executeDropView(statement: DropViewStatement): Promise<CreateTableExecutionResult>;
  executeDropViewWithOperationId(statement: DropViewStatement, verify?: () => Promise<void>): Promise<readonly [CreateTableExecutionResult, string]>;
  executeAlterTableDropForeignKey(statement: AlterTableDropForeignKeyStatement): Promise<CreateTableExecutionResult>;
  executeAlterTableDropForeignKeyWithOperationId(
    statement: AlterTableDropForeignKeyStatement,
  ): Promise<readonly [CreateTableExecutionResult, string]>;
  executeAlterTableDropColumn(statement: AlterTableDropColumnStatement): Promise<CreateTableExecutionResult>;
  executeAlterTableDropColumnWithOperationId(
    statement: AlterTableDropColumnStatement,
    verify?: () => Promise<void>,
  ): Promise<readonly [CreateTableExecutionResult, string]>;
  executeAlterTableAddColumn(statement: AlterTableAddColumnStatement): Promise<CreateTableExecutionResult>;
  executeAlterTableAddColumnWithOperationId(statement: AlterTableAddColumnStatement): Promise<readonly [CreateTableExecutionResult, string]>;
  executeAlterTableAddForeignKey(statement: AlterTableAddForeignKeyStatement): Promise<CreateTableExecutionResult>;
  executeAlterTableAddForeignKeyWithOperationId(statement: AlterTableAddForeignKeyStatement): Promise<readonly [CreateTableExecutionResult, string]>;
  executeAlterTableModifyColumn(statement: AlterTableModifyColumnStatement): Promise<CreateTableExecutionResult>;
  executeAlterTableModifyColumnWithOperationId(
    statement: AlterTableModifyColumnStatement,
    verify?: () => Promise<void>,
  ): Promise<readonly [CreateTableExecutionResult, string]>;
  executeAlterTableRenameColumn(statement: AlterTableRenameColumnStatement): Promise<CreateTableExecutionResult>;
  executeAlterTableRenameColumnWithOperationId(statement: AlterTableRenameColumnStatement): Promise<readonly [CreateTableExecutionResult, string]>;
  executeRenameTable(statement: RenameTableStatement): Promise<CreateTableExecutionResult>;
  executeRenameTableWithOperationId(statement: RenameTableStatement): Promise<readonly [CreateTableExecutionResult, string]>;
}

export interface MigrationAdministrationConnectionLayer {
  executeCreateAppendOnlyTrigger(statement: CreateAppendOnlyTriggerStatement): Promise<CreateTableExecutionResult>;
  executeCreateMigrationPrincipal(statement: CreateMigrationPrincipalStatement): Promise<CreateTableExecutionResult>;
  executeGrantMigrationPrivileges(statement: GrantMigrationPrivilegesStatement): Promise<CreateTableExecutionResult>;
  executeRevokeMigrationPrivileges(statement: RevokeMigrationPrivilegesStatement): Promise<CreateTableExecutionResult>;
  executeSetBinaryLogTrust(statement: SetBinaryLogTrustStatement): Promise<CreateTableExecutionResult>;
}

export interface ConnectionLayer {
  readonly queryTimeoutMs: number;
  queryOptions(): Readonly<{ timeout: number }>;
  query<T extends QueryResult>(
    options: Readonly<{ sql: string; timeout: number }>,
    values?: QueryValues,
  ): Promise<[T, import('mysql2').FieldPacket[]]>;
  verifyConnection(): Promise<void>;
  close(): Promise<void>;
}

export interface ConnectionLayerBundle extends ConnectionLayer {
  executeApprovedSql(sql: string): ReturnType<typeof executeApprovedSql>;
  readonly dml: DmlConnectionLayer;
  readonly ddl: DdlConnectionLayer;
  readonly migrationAdministration: MigrationAdministrationConnectionLayer;
}

interface DmlStatementData {
  readonly sql: string;
  readonly values?: ExecuteValues;
  readonly auditRequest?: DmlAuditRequest;
}

const dmlStatementRegistry = new WeakMap<DmlStatement, DmlStatementData>();
type DdlStatement =
  | CheckStatement
  | CreateSchemaStatement
  | CreateTableStatement
  | CreateViewStatement
  | CreateIndexStatement
  | CreateUniqueIndexStatement
  | DropIndexStatement
  | DropTableStatement
  | DropSchemaStatement
  | TruncateTableStatement
  | DropViewStatement
  | AlterTableDropForeignKeyStatement
  | AlterTableDropColumnStatement
  | AlterTableAddColumnStatement
  | AlterTableAddForeignKeyStatement
  | AlterTableModifyColumnStatement
  | AlterTableRenameColumnStatement
  | RenameTableStatement;
type DdlStatementData =
  | Readonly<{ operation: CheckOperation; sql: string; input: ReturnType<typeof normalizeCheck> }>
  | Readonly<{ operation: 'create_schema'; sql: string; input: CreateSchemaInput }>
  | Readonly<{ operation: 'create_table'; sql: string; input: CreateTableInput }>
  | Readonly<{ operation: 'create_view'; sql: string; input: CreateViewInput }>
  | Readonly<{ operation: 'create_index'; sql: string; input: CreateIndexInput }>
  | Readonly<{ operation: 'create_unique_index'; sql: string; input: CreateUniqueIndexInput }>
  | Readonly<{ operation: 'drop_index'; sql: string; input: DropIndexInput }>
  | Readonly<{ operation: 'drop_table'; sql: string; input: DropTableInput }>
  | Readonly<{ operation: 'drop_schema'; sql: string; input: DropSchemaInput }>
  | Readonly<{ operation: 'truncate_table'; sql: string; input: TruncateTableInput }>
  | Readonly<{ operation: 'drop_view'; sql: string; input: DropViewInput }>
  | Readonly<{ operation: 'alter_table_drop_foreign_key'; sql: string; input: AlterTableDropForeignKeyInput }>
  | Readonly<{ operation: 'alter_table_drop_column'; sql: string; input: AlterTableDropColumnInput }>
  | Readonly<{ operation: 'alter_table_add_column'; sql: string; input: AlterTableAddColumnInput }>
  | Readonly<{ operation: 'alter_table_add_foreign_key'; sql: string; input: AlterTableAddForeignKeyInput }>
  | Readonly<{ operation: 'alter_table_modify_column'; sql: string; input: AlterTableModifyColumnInput }>
  | Readonly<{ operation: 'alter_table_rename_column'; sql: string; input: AlterTableRenameColumnInput }>
  | Readonly<{ operation: 'rename_table'; sql: string; input: RenameTableInput }>;
const ddlStatementRegistry = new WeakMap<DdlStatement, DdlStatementData>();
interface MigrationTriggerStatementData {
  readonly sql: string;
}
const migrationTriggerStatementRegistry = new WeakMap<CreateAppendOnlyTriggerStatement, MigrationTriggerStatementData>();
interface MigrationAdministrationStatementData {
  readonly sql: string;
  readonly values: readonly [string];
}
const migrationAdministrationStatementRegistry = new WeakMap<CreateMigrationPrincipalStatement, MigrationAdministrationStatementData>();
interface MigrationGrantStatementData {
  readonly sql: string;
}
const migrationGrantStatementRegistry = new WeakMap<
  GrantMigrationPrivilegesStatement | RevokeMigrationPrivilegesStatement,
  MigrationGrantStatementData
>();
interface BinaryLogTrustStatementData {
  readonly sql: string;
}
const binaryLogTrustStatementRegistry = new WeakMap<SetBinaryLogTrustStatement, BinaryLogTrustStatementData>();

/** Creates the sole executable CREATE TRIGGER capability from a declarative input. */
export function createCreateAppendOnlyTriggerStatement(input: CreateAppendOnlyTriggerInput): CreateAppendOnlyTriggerStatement {
  let normalized: CreateAppendOnlyTriggerInput;
  let statementData: MigrationTriggerStatementData;
  try {
    normalized = normalizeCreateAppendOnlyTriggerInput(input);
    statementData = buildCreateAppendOnlyTriggerStatement(normalized);
  } catch {
    throw new MigrationAdministrationPolicyError();
  }
  const statement = Object.freeze({}) as CreateAppendOnlyTriggerStatement;
  migrationTriggerStatementRegistry.set(statement, Object.freeze(statementData));
  return statement;
}

/** Creates the sole executable CREATE USER capability from normalized input and an internally resolved password. */
export function createCreateMigrationPrincipalStatement(input: CreateMigrationPrincipalInput, password: string): CreateMigrationPrincipalStatement {
  let normalized: CreateMigrationPrincipalInput;
  let statementData: MigrationAdministrationStatementData;
  try {
    normalized = normalizeCreateMigrationPrincipalInput(input);
    statementData = buildCreateMigrationPrincipalStatement(normalized, password);
  } catch {
    throw new MigrationAdministrationPolicyError();
  }
  const statement = Object.freeze({}) as CreateMigrationPrincipalStatement;
  migrationAdministrationStatementRegistry.set(statement, Object.freeze(statementData));
  return statement;
}

/** Creates the sole executable GRANT capability from validated schema-, table-, or column-scoped input. */
export function createGrantMigrationPrivilegesStatement(input: GrantMigrationPrivilegesInput): GrantMigrationPrivilegesStatement {
  let normalized: GrantMigrationPrivilegesInput;
  let statementData: MigrationGrantStatementData;
  try {
    normalized = normalizeGrantMigrationPrivilegesInput(input);
    statementData = buildGrantMigrationPrivilegesStatement(normalized);
  } catch {
    throw new MigrationAdministrationPolicyError();
  }
  const statement = Object.freeze({}) as GrantMigrationPrivilegesStatement;
  migrationGrantStatementRegistry.set(statement, Object.freeze(statementData));
  return statement;
}

/** Creates the sole executable REVOKE capability from validated schema-, table-, or column-scoped input. */
export function createRevokeMigrationPrivilegesStatement(input: RevokeMigrationPrivilegesInput): RevokeMigrationPrivilegesStatement {
  let normalized: RevokeMigrationPrivilegesInput;
  let statementData: MigrationGrantStatementData;
  try {
    normalized = normalizeRevokeMigrationPrivilegesInput(input);
    statementData = buildRevokeMigrationPrivilegesStatement(normalized);
  } catch {
    throw new MigrationAdministrationPolicyError();
  }
  const statement = Object.freeze({}) as RevokeMigrationPrivilegesStatement;
  migrationGrantStatementRegistry.set(statement, Object.freeze(statementData));
  return statement;
}

/** Creates the sole executable SET GLOBAL statement for the binary-log trust prerequisite. */
export function createSetBinaryLogTrustStatement(input: SetBinaryLogTrustInput): SetBinaryLogTrustStatement {
  let normalized: SetBinaryLogTrustInput;
  let statementData: BinaryLogTrustStatementData;
  try {
    normalized = normalizeSetBinaryLogTrustInput(input);
    statementData = buildSetBinaryLogTrustStatement(normalized);
  } catch {
    throw new MigrationAdministrationPolicyError();
  }
  const statement = Object.freeze({}) as SetBinaryLogTrustStatement;
  binaryLogTrustStatementRegistry.set(statement, Object.freeze(statementData));
  return statement;
}

/** Creates the capability-bound form of the option-limited CREATE SCHEMA statement. */
export function createCreateSchemaStatement(input: CreateSchemaInput): CreateSchemaStatement {
  let sql: string;
  let normalized: CreateSchemaInput;
  try {
    normalized = normalizeCreateSchemaInput(input);
    sql = buildCreateSchemaStatement(normalized).sql;
  } catch {
    throw new DdlPolicyError();
  }
  const statement = Object.freeze({}) as CreateSchemaStatement;
  ddlStatementRegistry.set(statement, Object.freeze({ operation: 'create_schema', sql, input: normalized }));
  return statement;
}

/** Creates the only executable DDL capability, from a freshly normalized structured input. */
export function createCreateTableStatement(input: CreateTableInput): CreateTableStatement {
  let sql: string;
  let normalized: CreateTableInput;
  try {
    normalized = normalizeCreateTableInput(input);
    sql = buildCreateTableStatement(normalized).sql;
  } catch {
    throw new DdlPolicyError();
  }
  const statement = Object.freeze({}) as CreateTableStatement;
  ddlStatementRegistry.set(statement, Object.freeze({ operation: 'create_table', sql, input: normalized }));
  return statement;
}

/** Creates the capability-bound projection-only CREATE VIEW statement. */
export function createCreateViewStatement(input: CreateViewInput): CreateViewStatement {
  let sql: string;
  let normalized: CreateViewInput;
  try {
    normalized = normalizeCreateViewInput(input);
    sql = buildCreateViewStatement(normalized).sql;
  } catch {
    throw new DdlPolicyError();
  }
  const statement = Object.freeze({}) as CreateViewStatement;
  ddlStatementRegistry.set(statement, Object.freeze({ operation: 'create_view', sql, input: normalized }));
  return statement;
}

/** Creates the capability-bound form of the supported plain CREATE INDEX statement. */
export function createCreateIndexStatement(input: CreateIndexInput): CreateIndexStatement {
  let sql: string;
  let normalized: CreateIndexInput;
  try {
    normalized = normalizeCreateIndexInput(input);
    sql = buildCreateIndexStatement(normalized).sql;
  } catch {
    throw new DdlPolicyError();
  }
  const statement = Object.freeze({}) as CreateIndexStatement;
  ddlStatementRegistry.set(statement, Object.freeze({ operation: 'create_index', sql, input: normalized }));
  return statement;
}

/** Creates the capability-bound form of the supported plain CREATE UNIQUE INDEX statement. */
export function createCreateUniqueIndexStatement(input: CreateUniqueIndexInput): CreateUniqueIndexStatement {
  let sql: string;
  let normalized: CreateUniqueIndexInput;
  try {
    normalized = normalizeCreateUniqueIndexInput(input);
    sql = buildCreateUniqueIndexStatement(normalized).sql;
  } catch {
    throw new DdlPolicyError();
  }
  const statement = Object.freeze({}) as CreateUniqueIndexStatement;
  ddlStatementRegistry.set(statement, Object.freeze({ operation: 'create_unique_index', sql, input: normalized }));
  return statement;
}

/** Creates the capability-bound form of the supported named secondary-index DROP INDEX statement. */
export function createDropIndexStatement(input: DropIndexInput): DropIndexStatement {
  let sql: string;
  let normalized: DropIndexInput;
  try {
    normalized = normalizeDropIndexInput(input);
    sql = buildDropIndexStatement(normalized).sql;
  } catch {
    throw new DdlPolicyError();
  }
  const statement = Object.freeze({}) as DropIndexStatement;
  ddlStatementRegistry.set(statement, Object.freeze({ operation: 'drop_index', sql, input: normalized }));
  return statement;
}

/** Creates the capability-bound form of the supported named DROP TABLE statement. */
export function createDropTableStatement(input: DropTableInput): DropTableStatement {
  let sql: string;
  let normalized: DropTableInput;
  try {
    normalized = normalizeDropTableInput(input);
    sql = buildDropTableStatement(normalized).sql;
  } catch {
    throw new DdlPolicyError();
  }
  const statement = Object.freeze({}) as DropTableStatement;
  ddlStatementRegistry.set(statement, Object.freeze({ operation: 'drop_table', sql, input: normalized }));
  return statement;
}

/** Creates the capability-bound form of the supported named DROP SCHEMA statement. */
export function createDropSchemaStatement(input: DropSchemaInput): DropSchemaStatement {
  let sql: string;
  let normalized: DropSchemaInput;
  try {
    normalized = normalizeDropSchemaInput(input);
    sql = buildDropSchemaStatement(normalized).sql;
  } catch (error) {
    if (safeInstanceOf(error, DdlPolicyError)) throw error;
    throw new DdlPolicyError();
  }
  const statement = Object.freeze({}) as DropSchemaStatement;
  ddlStatementRegistry.set(statement, Object.freeze({ operation: 'drop_schema', sql, input: normalized }));
  return statement;
}

/** Creates the capability-bound form of the supported named TRUNCATE TABLE statement. */
export function createTruncateTableStatement(input: TruncateTableInput): TruncateTableStatement {
  let sql: string;
  let normalized: TruncateTableInput;
  try {
    normalized = normalizeTruncateTableInput(input);
    sql = buildTruncateTableStatement(normalized).sql;
  } catch {
    throw new DdlPolicyError();
  }
  const statement = Object.freeze({}) as TruncateTableStatement;
  ddlStatementRegistry.set(statement, Object.freeze({ operation: 'truncate_table', sql, input: normalized }));
  return statement;
}

/** Creates the capability-bound form of the supported named DROP VIEW statement. */
export function createDropViewStatement(input: DropViewInput): DropViewStatement {
  let sql: string;
  let normalized: DropViewInput;
  try {
    normalized = normalizeDropViewInput(input);
    sql = buildDropViewStatement(normalized).sql;
  } catch {
    throw new DdlPolicyError();
  }
  const statement = Object.freeze({}) as DropViewStatement;
  ddlStatementRegistry.set(statement, Object.freeze({ operation: 'drop_view', sql, input: normalized }));
  return statement;
}

/** Creates the capability-bound form of the supported named foreign-key DROP statement. */
export function createAlterTableDropForeignKeyStatement(input: AlterTableDropForeignKeyInput): AlterTableDropForeignKeyStatement {
  let sql: string;
  let normalized: AlterTableDropForeignKeyInput;
  try {
    normalized = normalizeAlterTableDropForeignKeyInput(input);
    sql = buildAlterTableDropForeignKeyStatement(normalized).sql;
  } catch {
    throw new DdlPolicyError();
  }
  const statement = Object.freeze({}) as AlterTableDropForeignKeyStatement;
  ddlStatementRegistry.set(statement, Object.freeze({ operation: 'alter_table_drop_foreign_key', sql, input: normalized }));
  return statement;
}

/** Creates the capability-bound form of the supported one-column DROP COLUMN statement. */
export function createAlterTableDropColumnStatement(input: AlterTableDropColumnInput): AlterTableDropColumnStatement {
  let sql: string;
  let normalized: AlterTableDropColumnInput;
  try {
    normalized = normalizeAlterTableDropColumnInput(input);
    sql = buildAlterTableDropColumnStatement(normalized).sql;
  } catch {
    throw new DdlPolicyError();
  }
  const statement = Object.freeze({}) as AlterTableDropColumnStatement;
  ddlStatementRegistry.set(statement, Object.freeze({ operation: 'alter_table_drop_column', sql, input: normalized }));
  return statement;
}

/** Creates the capability-bound form of the supported nullable ALTER TABLE ADD COLUMN statement. */
export function createAlterTableAddColumnStatement(input: AlterTableAddColumnInput): AlterTableAddColumnStatement {
  let sql: string;
  let normalized: AlterTableAddColumnInput;
  try {
    normalized = normalizeAlterTableAddColumnInput(input);
    sql = buildAlterTableAddColumnStatement(normalized).sql;
  } catch {
    throw new DdlPolicyError();
  }
  const statement = Object.freeze({}) as AlterTableAddColumnStatement;
  ddlStatementRegistry.set(statement, Object.freeze({ operation: 'alter_table_add_column', sql, input: normalized }));
  return statement;
}

/** Creates the capability-bound form of the supported intra-schema foreign key statement. */
export function createAlterTableAddForeignKeyStatement(input: AlterTableAddForeignKeyInput): AlterTableAddForeignKeyStatement {
  let sql: string;
  let normalized: AlterTableAddForeignKeyInput;
  try {
    normalized = normalizeAlterTableAddForeignKeyInput(input);
    sql = buildAlterTableAddForeignKeyStatement(normalized).sql;
  } catch {
    throw new DdlPolicyError();
  }
  const statement = Object.freeze({}) as AlterTableAddForeignKeyStatement;
  ddlStatementRegistry.set(statement, Object.freeze({ operation: 'alter_table_add_foreign_key', sql, input: normalized }));
  return statement;
}

/** Creates the capability-bound form of the supported one-column MODIFY COLUMN statement. */
export function createAlterTableModifyColumnStatement(input: AlterTableModifyColumnInput): AlterTableModifyColumnStatement {
  let sql: string;
  let normalized: AlterTableModifyColumnInput;
  try {
    normalized = normalizeAlterTableModifyColumnInput(input);
    sql = buildAlterTableModifyColumnStatement(normalized).sql;
  } catch {
    throw new DdlPolicyError();
  }
  const statement = Object.freeze({}) as AlterTableModifyColumnStatement;
  ddlStatementRegistry.set(statement, Object.freeze({ operation: 'alter_table_modify_column', sql, input: normalized }));
  return statement;
}

/** Creates the capability-bound form of the supported one-column RENAME COLUMN statement. */
export function createAlterTableRenameColumnStatement(input: AlterTableRenameColumnInput): AlterTableRenameColumnStatement {
  let sql: string;
  let normalized: AlterTableRenameColumnInput;
  try {
    normalized = normalizeAlterTableRenameColumnInput(input);
    sql = buildAlterTableRenameColumnStatement(normalized).sql;
  } catch {
    throw new DdlPolicyError();
  }
  const statement = Object.freeze({}) as AlterTableRenameColumnStatement;
  ddlStatementRegistry.set(statement, Object.freeze({ operation: 'alter_table_rename_column', sql, input: normalized }));
  return statement;
}

/** Creates the capability-bound form of the supported intra-schema RENAME TABLE statement. */
export function createRenameTableStatement(input: RenameTableInput): RenameTableStatement {
  let sql: string;
  let normalized: RenameTableInput;
  try {
    normalized = normalizeRenameTableInput(input);
    sql = buildRenameTableStatement(normalized).sql;
  } catch {
    throw new DdlPolicyError();
  }
  const statement = Object.freeze({}) as RenameTableStatement;
  ddlStatementRegistry.set(statement, Object.freeze({ operation: 'rename_table', sql, input: normalized }));
  return statement;
}

function isPlainObject(value: object): boolean {
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function snapshotDmlValue(value: unknown, activeObjects = new WeakSet<object>()): unknown {
  if (Array.isArray(value)) {
    if (activeObjects.has(value)) {
      throw new DmlPolicyError();
    }

    activeObjects.add(value);
    try {
      return Object.freeze(value.map((nestedValue) => snapshotDmlValue(nestedValue, activeObjects)));
    } finally {
      activeObjects.delete(value);
    }
  }

  if (safeInstanceOf(value, Date)) {
    return new Date((value as Date).getTime());
  }

  if (Buffer.isBuffer(value)) {
    return Buffer.from(value);
  }

  if (safeInstanceOf(value, Uint8Array)) {
    return new Uint8Array(value as Uint8Array);
  }

  if (typeof value === 'object' && value !== null && isPlainObject(value)) {
    if (activeObjects.has(value)) {
      throw new DmlPolicyError();
    }

    activeObjects.add(value);
    const snapshot: Record<string, unknown> = {};
    try {
      for (const [key, nestedValue] of Object.entries(value)) {
        snapshot[key] = snapshotDmlValue(nestedValue, activeObjects);
      }
      return Object.freeze(snapshot);
    } finally {
      activeObjects.delete(value);
    }
  }

  return value;
}

function freezeAuditInput(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return value;
  for (const nestedValue of Object.values(value)) freezeAuditInput(nestedValue);
  return Object.freeze(value);
}

function assertDmlOperationInput(operation: 'insert' | 'upsert' | 'update' | 'delete', input: unknown): void {
  try {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
      throw new DmlPolicyError();
    }

    if ((operation === 'insert' || operation === 'upsert') && (!Object.hasOwn(input, 'rows') || Object.hasOwn(input, 'values'))) {
      throw new DmlPolicyError();
    }

    if ((operation === 'update' || operation === 'delete') && Object.hasOwn(input, 'rows')) {
      throw new DmlPolicyError();
    }
  } catch (error) {
    if (safeInstanceOf(error, DmlPolicyError)) throw error;
    throw new DmlPolicyError();
  }
}

/** Creates the only capability-bearing DML statement form, atomically bound to its validated builder input. */
export function createAuditedDmlStatement(
  operation: 'insert' | 'upsert' | 'update' | 'delete',
  input: InsertDmlBuilderInput | UpsertDmlBuilderInput | UpdateDmlBuilderInput | DeleteDmlBuilderInput,
): DmlStatement {
  if (operation !== 'insert' && operation !== 'upsert' && operation !== 'update' && operation !== 'delete') throw new DmlPolicyError();
  assertDmlOperationInput(operation, input);
  let auditInput: InsertDmlBuilderInput | UpdateDmlBuilderInput | DeleteDmlBuilderInput;
  try {
    auditInput = freezeAuditInput(structuredClone(input)) as InsertDmlBuilderInput | UpdateDmlBuilderInput | DeleteDmlBuilderInput;
  } catch {
    throw new DmlPolicyError();
  }
  const built =
    operation === 'upsert'
      ? buildUpsertStatement(auditInput as UpsertDmlBuilderInput)
      : operation === 'insert'
        ? buildInsertStatement(auditInput as InsertDmlBuilderInput)
        : operation === 'update'
          ? buildUpdateStatement(auditInput as UpdateDmlBuilderInput)
          : buildDeleteStatement(auditInput as DeleteDmlBuilderInput);
  const auditRequest: DmlAuditRequest =
    operation === 'insert' || operation === 'upsert'
      ? Object.freeze({
          operation,
          ...(operation === 'upsert'
            ? {
                primaryKey: (auditInput as UpsertDmlBuilderInput).conflictColumns,
                assignmentColumns: (auditInput as UpsertDmlBuilderInput).updateColumns,
              }
            : {}),
          target: Object.freeze({
            schema: (auditInput as InsertDmlBuilderInput).target.schema,
            table: (auditInput as InsertDmlBuilderInput).target.table,
          }),
          reason: (auditInput as InsertDmlBuilderInput).target.reason,
          rowCount: (auditInput as InsertDmlBuilderInput).rows.length,
          columns: (auditInput as InsertDmlBuilderInput).columns,
          values: (auditInput as InsertDmlBuilderInput).rows.flatMap((row) =>
            (auditInput as InsertDmlBuilderInput).columns.map((column) => row[column]),
          ),
        })
      : operation === 'update'
        ? Object.freeze({ operation: 'update', input: auditInput as UpdateDmlBuilderInput })
        : Object.freeze({ operation: 'delete', input: auditInput as DeleteDmlBuilderInput });
  const statement = Object.freeze({}) as DmlStatement;
  dmlStatementRegistry.set(
    statement,
    Object.freeze({
      sql: built.sql,
      values: snapshotDmlValue(built.values) as ExecuteValues,
      auditRequest,
    }),
  );
  return statement;
}

/** @deprecated Raw SQL cannot create an executable DML capability. */
export function createInternalDmlStatement(_sql: string, _values?: ExecuteValues, _auditRequest?: DmlAuditRequest): DmlStatement {
  return Object.freeze({}) as DmlStatement;
}

function toPoolOptions(config: ConnectionConfig): PoolOptions {
  return {
    host: config.host,
    port: config.port,
    database: config.database,
    user: config.user,
    password: config.password,
    ssl: config.tls ? { ...config.tls } : undefined,
    waitForConnections: true,
    connectionLimit: config.poolLimit,
    maxIdle: config.poolLimit,
    idleTimeout: config.idleTimeoutMs,
    queueLimit: config.queueLimit,
    connectTimeout: config.connectTimeoutMs,
    multipleStatements: false,
    flags: ['-LOCAL_FILES'],
    supportBigNumbers: true,
    bigNumberStrings: true,
    enableKeepAlive: true,
    keepAliveInitialDelay: 0,
  };
}

function createPool(config: ConnectionConfig, driver: PoolFactory = mysql): Pool {
  if (!driver || typeof driver.createPool !== 'function') {
    throw new TypeError('A MySQL driver with createPool(options) is required.');
  }

  try {
    return driver.createPool(toPoolOptions(config));
  } catch {
    throw new ConnectionError('MySQL pool could not be initialized. Verify the installed driver is compatible with this server.');
  }
}

export function createConnectionLayer({
  environment = process.env,
  driver = mysql,
  readFile,
  dmlAuditWriter,
  ddlAuditWriter,
}: Readonly<{
  environment?: Environment;
  driver?: PoolFactory;
  readFile?: ReadFile;
  dmlAuditWriter?: DmlAuditWriter;
  ddlAuditWriter?: DdlAuditWriter;
}> = {}): ConnectionLayerBundle {
  const config = loadConnectionConfig(environment, { readFile });
  const pool = createPool(config, driver);
  const queryOptions = Object.freeze({ timeout: config.queryTimeoutMs });
  const metadataConnection = (exclusive: PoolConnection | undefined): ConnectionLayer => ({
    query: (options, values) => (exclusive === undefined ? pool.query(options, values) : exclusive.query(options, values)),
    queryOptions: () => queryOptions,
    queryTimeoutMs: config.queryTimeoutMs,
    verifyConnection: async () => {
      if (exclusive !== undefined) await exclusive.ping();
    },
    close: async () => {},
  });

  const executeDmlInternal = async <T extends QueryResult>(statement: DmlStatement): Promise<[T, import('mysql2').FieldPacket[], string]> => {
    let statementData: DmlStatementData | undefined;
    try {
      if (typeof statement !== 'object' || statement === null || !dmlStatementRegistry.has(statement)) {
        throw new DmlPolicyError();
      }

      statementData = dmlStatementRegistry.get(statement);
      if (statementData === undefined) {
        throw new DmlPolicyError();
      }
    } catch (error) {
      if (safeInstanceOf(error, DmlPolicyError)) {
        throw error;
      }

      throw new DmlPolicyError();
    }

    if (statementData === undefined) {
      throw new DmlPolicyError();
    }

    const { sql, values } = statementData;
    if (statementData.auditRequest === undefined) throw new DmlPolicyError();
    let audit: DmlAuditAttempt;
    try {
      audit = (await import('./dml-audit.js')).createDmlAuditAttempt(statementData.auditRequest, { writer: dmlAuditWriter });
    } catch {
      throw new ConnectionError('The DML audit could not be started.');
    }

    let submitted = false;
    try {
      assertDmlSql(sql);
      audit.markSubmitted();
      submitted = true;
      const [result, fields] = await pool.execute<T>({ sql, timeout: config.queryTimeoutMs }, values);
      let normalizedResult = result;
      let affectedCount: number | undefined;
      if (statementData.auditRequest.operation === 'insert' || statementData.auditRequest.operation === 'upsert') {
        const normalizedInsertResult = normalizeInsertResult(
          result,
          statementData.auditRequest.operation === 'upsert' ? 2 * statementData.auditRequest.rowCount : MAX_DML_ROWS,
        );
        normalizedResult = normalizedInsertResult as unknown as T;
        affectedCount = normalizedInsertResult.affectedRows;
      } else {
        const normalizedUpdateResult = normalizeUpdateResult(result);
        normalizedResult = normalizedUpdateResult as unknown as T;
        affectedCount = normalizedUpdateResult.affectedRows;
      }
      audit.emit({ affectedCount });
      return [normalizedResult as T, fields, audit.operationId];
    } catch (error) {
      let safeError: unknown;
      if (isQueryTimeout(error)) {
        safeError = new QueryTimeoutError(submitted);
      } else if (isTransportLoss(error)) {
        safeError = new ConnectionError('Unable to execute the DML statement.', submitted);
      } else if (safeInstanceOf(error, DmlResultError)) {
        safeError = error;
      } else if (safeInstanceOf(error, DmlPolicyError)) {
        safeError = error;
      } else {
        safeError = new DmlDriverError(safeDriverCode(error), submitted);
      }
      audit.emit({ error: safeError });
      throw safeError;
    }
  };

  const dml: DmlConnectionLayer = Object.freeze({
    async executeDml<T extends QueryResult>(statement: DmlStatement): Promise<[T, import('mysql2').FieldPacket[]]> {
      const [result, fields] = await executeDmlInternal<T>(statement);
      return [result, fields];
    },
    async executeDmlWithOperationId<T extends QueryResult>(statement: DmlStatement): Promise<[T, import('mysql2').FieldPacket[], string]> {
      return executeDmlInternal<T>(statement);
    },
  });

  async function executeDdlWithOperationId(
    statement: DdlStatement,
    expected: DdlStatementData['operation'],
    verify?: () => Promise<void>,
    preflight?: DdlPreflight,
  ): Promise<readonly [CreateTableExecutionResult, string]> {
    let statementData: DdlStatementData | undefined;
    let auditRequest: unknown;
    try {
      if (typeof statement === 'object' && statement !== null && ddlStatementRegistry.has(statement))
        statementData = ddlStatementRegistry.get(statement);
      if (statementData !== undefined) auditRequest = statementData.input;
    } catch {
      statementData = undefined;
      auditRequest = undefined;
    }

    let audit: DdlAuditAttempt;
    try {
      audit = (await import('./ddl-audit.js')).createDdlAuditAttempt(auditRequest, { writer: ddlAuditWriter, operation: statementData?.operation });
    } catch {
      throw new ConnectionError('The DDL audit could not be started.');
    }

    let submitted = false;
    let exclusiveConnection: PoolConnection | undefined;
    try {
      if (statementData === undefined || statementData.operation !== expected) throw new DdlPolicyError();
      if (statementData.operation === 'alter_table_add_check_constraint' || statementData.operation === 'alter_table_drop_check_constraint') {
        if (statementData.sql !== checkSql(statementData.operation, statementData.input)) throw new DdlPolicyError();
      } else if (statementData.operation === 'create_schema') assertCreateSchemaSql(statementData.sql);
      else if (statementData.operation === 'create_table') assertCreateTableSql(statementData.sql);
      else if (statementData.operation === 'create_view') assertCreateViewSql(statementData.sql);
      else if (statementData.operation === 'create_index') assertCreateIndexSql(statementData.sql);
      else if (statementData.operation === 'create_unique_index') assertCreateUniqueIndexSql(statementData.sql);
      else if (statementData.operation === 'drop_index') assertDropIndexSql(statementData.sql);
      else if (statementData.operation === 'drop_table') assertDropTableSql(statementData.sql);
      else if (statementData.operation === 'drop_schema') assertDropSchemaSql(statementData.sql);
      else if (statementData.operation === 'truncate_table') assertTruncateTableSql(statementData.sql);
      else if (statementData.operation === 'drop_view') assertDropViewSql(statementData.sql);
      else if (statementData.operation === 'alter_table_drop_foreign_key') assertAlterTableDropForeignKeySql(statementData.sql);
      else if (statementData.operation === 'alter_table_drop_column') assertAlterTableDropColumnSql(statementData.sql);
      else if (statementData.operation === 'alter_table_add_column') assertAlterTableAddColumnSql(statementData.sql);
      else if (statementData.operation === 'alter_table_add_foreign_key') assertAlterTableAddForeignKeySql(statementData.sql);
      else if (statementData.operation === 'alter_table_modify_column') assertAlterTableModifyColumnSql(statementData.sql);
      else if (statementData.operation === 'alter_table_rename_column') assertAlterTableRenameColumnSql(statementData.sql);
      else assertRenameTableSql(statementData.sql);
      const requiresMetadataConnection =
        expected === 'drop_schema' ||
        expected === 'alter_table_add_check_constraint' ||
        expected === 'alter_table_drop_check_constraint' ||
        ((expected === 'drop_table' || expected === 'truncate_table') && preflight !== undefined);
      let metadataLayer: ConnectionLayer | undefined;
      if (requiresMetadataConnection) {
        const candidatePool = pool as Pool & { getConnection?: () => Promise<PoolConnection> };
        if (typeof candidatePool.getConnection === 'function') {
          exclusiveConnection = await candidatePool.getConnection();
          metadataLayer = metadataConnection(exclusiveConnection);
        } else {
          metadataLayer = metadataConnection(undefined);
        }
        if (statementData.operation === 'alter_table_add_check_constraint' || statementData.operation === 'alter_table_drop_check_constraint') {
          await checkMetadata(metadataLayer, statementData.input, false);
        } else if (expected === 'drop_schema') {
          const dropSchemaInput = (statementData as Extract<DdlStatementData, { operation: 'drop_schema' }>).input;
          await validateDropSchemaMetadata(metadataLayer, dropSchemaInput);
        } else if (preflight !== undefined) {
          await preflight(metadataLayer);
        }
      }
      audit.markSubmitted();
      submitted = true;
      const [result] = await (exclusiveConnection ?? pool).execute({ sql: statementData.sql, timeout: config.queryTimeoutMs });
      const checkChange = expected === 'alter_table_add_check_constraint' || expected === 'alter_table_drop_check_constraint';
      const normalizedResult = normalizeCreateTableResult(
        result,
        expected === 'create_schema' ? 1 : expected === 'drop_schema' || checkChange ? undefined : 0,
      );
      if (statementData.operation === 'alter_table_add_check_constraint' || statementData.operation === 'alter_table_drop_check_constraint') {
        if (!metadataLayer) throw new DdlResultError();
        try {
          await checkMetadata(metadataLayer, statementData.input, true);
        } catch {
          throw new DdlResultError();
        }
      } else if (expected === 'drop_schema') {
        const dropSchemaInput = (statementData as Extract<DdlStatementData, { operation: 'drop_schema' }>).input;
        if (metadataLayer === undefined) throw new DdlResultError();
        await verifyDropSchemaMetadata(metadataLayer, dropSchemaInput.schema);
      } else if (verify !== undefined) {
        await verify();
      }
      audit.emit();
      return [normalizedResult, audit.operationId];
    } catch (error) {
      let safeError: unknown;
      if (isQueryTimeout(error)) safeError = new QueryTimeoutError(submitted);
      else if (isTransportLoss(error)) safeError = new ConnectionError('Unable to execute the DDL statement.', submitted);
      else if (
        safeInstanceOf(error, DdlResultError) ||
        safeInstanceOf(error, DdlPolicyError) ||
        safeInstanceOf(error, DdlDriverError) ||
        safeInstanceOf(error, CheckMetadataError) ||
        (error instanceof Error && error.name === 'DropTableMetadataError') ||
        (error instanceof Error && error.name === 'DropSchemaMetadataError') ||
        (error instanceof Error && error.name === 'DropSchemaVerificationError') ||
        (error instanceof Error && error.name === 'TruncateTableMetadataError')
      )
        safeError = error;
      else safeError = new DdlDriverError(safeDdlDriverCode(error), submitted);
      audit.emit({ error: safeError });
      throw safeError;
    } finally {
      if (exclusiveConnection !== undefined) {
        exclusiveConnection.release();
      }
    }
  }

  async function executeCreateAppendOnlyTrigger(statement: CreateAppendOnlyTriggerStatement): Promise<CreateTableExecutionResult> {
    let statementData: MigrationTriggerStatementData | undefined;
    try {
      if (typeof statement !== 'object' || statement === null || !migrationTriggerStatementRegistry.has(statement))
        throw new MigrationAdministrationPolicyError();
      statementData = migrationTriggerStatementRegistry.get(statement);
      if (statementData === undefined) throw new MigrationAdministrationPolicyError();
      assertCreateAppendOnlyTriggerSql(statementData.sql);
    } catch {
      throw new MigrationAdministrationInputError();
    }

    let submitted = false;
    try {
      submitted = true;
      // MySQL does not support CREATE TRIGGER through the prepared-statement protocol.
      const [result] = await pool.query({ sql: statementData.sql, timeout: config.queryTimeoutMs });
      return normalizeCreateTableResult(result, 0);
    } catch (error) {
      if (isQueryTimeout(error) || isTransportLoss(error) || safeInstanceOf(error, DdlResultError))
        throw new MigrationAdministrationExecutionError(submitted);
      if (safeInstanceOf(error, MigrationAdministrationInputError)) throw error;
      throw new MigrationAdministrationDriverError(safeMigrationAdministrationDriverCode(error), submitted);
    }
  }

  async function executeCreateMigrationPrincipal(statement: CreateMigrationPrincipalStatement): Promise<CreateTableExecutionResult> {
    let statementData: MigrationAdministrationStatementData | undefined;
    try {
      if (typeof statement !== 'object' || statement === null || !migrationAdministrationStatementRegistry.has(statement))
        throw new MigrationAdministrationPolicyError();
      statementData = migrationAdministrationStatementRegistry.get(statement);
      if (statementData === undefined) throw new MigrationAdministrationPolicyError();
      assertCreateMigrationPrincipalSql(statementData.sql);
    } catch {
      throw new MigrationAdministrationInputError();
    }

    let connection: PoolConnection | undefined;
    let submitted = false;
    try {
      connection = await pool.getConnection();
      const [rows] = await connection.query({
        sql: 'SELECT @@SESSION.sql_mode AS sqlMode, @@SESSION.character_set_client AS characterSet',
        timeout: config.queryTimeoutMs,
      });
      const settings = Array.isArray(rows) && rows.length === 1 ? rows[0] : undefined;
      if (
        typeof settings !== 'object' ||
        settings === null ||
        !('sqlMode' in settings) ||
        typeof settings.sqlMode !== 'string' ||
        !('characterSet' in settings) ||
        settings.characterSet !== 'utf8mb4'
      ) {
        throw new MigrationAdministrationExecutionError(false);
      }
      const password = statementData.values[0];
      // CREATE USER requires a literal password. Escape for the same connection that will send it.
      const passwordLiteral = settings.sqlMode.split(',').includes('NO_BACKSLASH_ESCAPES')
        ? "'" + password.replaceAll("'", "''") + "'"
        : mysql.escape(password);
      const sql = statementData.sql.slice(0, -1) + passwordLiteral;
      submitted = true;
      const [result] = await connection.query({ sql, timeout: config.queryTimeoutMs });
      return normalizeCreateTableResult(result, 0);
    } catch (error) {
      if (isQueryTimeout(error) || isTransportLoss(error)) {
        connection?.destroy();
        connection = undefined;
        throw new MigrationAdministrationExecutionError(submitted);
      }
      if (!submitted || safeInstanceOf(error, DdlResultError)) throw new MigrationAdministrationExecutionError(submitted);
      if (safeInstanceOf(error, MigrationAdministrationInputError)) throw error;
      throw new MigrationAdministrationDriverError(safeMigrationAdministrationDriverCode(error), submitted);
    } finally {
      connection?.release();
    }
  }

  async function executeGrantMigrationPrivileges(statement: GrantMigrationPrivilegesStatement): Promise<CreateTableExecutionResult> {
    let statementData: MigrationGrantStatementData | undefined;
    try {
      if (typeof statement !== 'object' || statement === null || !migrationGrantStatementRegistry.has(statement))
        throw new MigrationAdministrationPolicyError();
      statementData = migrationGrantStatementRegistry.get(statement);
      if (statementData === undefined) throw new MigrationAdministrationPolicyError();
      assertGrantMigrationPrivilegesSql(statementData.sql);
    } catch {
      throw new MigrationAdministrationInputError();
    }

    let submitted = false;
    try {
      submitted = true;
      const [result] = await pool.execute({ sql: statementData.sql, timeout: config.queryTimeoutMs });
      return normalizeCreateTableResult(result, 0);
    } catch (error) {
      if (isQueryTimeout(error) || isTransportLoss(error) || safeInstanceOf(error, DdlResultError))
        throw new MigrationAdministrationExecutionError(submitted);
      if (safeInstanceOf(error, MigrationAdministrationInputError)) throw error;
      throw new MigrationAdministrationDriverError(safeMigrationAdministrationDriverCode(error), submitted);
    }
  }

  async function executeRevokeMigrationPrivileges(statement: RevokeMigrationPrivilegesStatement): Promise<CreateTableExecutionResult> {
    let statementData: MigrationGrantStatementData | undefined;
    try {
      if (typeof statement !== 'object' || statement === null || !migrationGrantStatementRegistry.has(statement))
        throw new MigrationAdministrationPolicyError();
      statementData = migrationGrantStatementRegistry.get(statement);
      if (statementData === undefined) throw new MigrationAdministrationPolicyError();
      assertRevokeMigrationPrivilegesSql(statementData.sql);
    } catch {
      throw new MigrationAdministrationInputError();
    }

    let submitted = false;
    try {
      submitted = true;
      const [result] = await pool.execute({ sql: statementData.sql, timeout: config.queryTimeoutMs });
      return normalizeCreateTableResult(result, 0);
    } catch (error) {
      if (isQueryTimeout(error) || isTransportLoss(error) || safeInstanceOf(error, DdlResultError))
        throw new MigrationAdministrationExecutionError(submitted);
      if (safeInstanceOf(error, MigrationAdministrationInputError)) throw error;
      throw new MigrationAdministrationDriverError(safeMigrationAdministrationDriverCode(error), submitted);
    }
  }

  async function executeSetBinaryLogTrust(statement: SetBinaryLogTrustStatement): Promise<CreateTableExecutionResult> {
    let statementData: BinaryLogTrustStatementData | undefined;
    try {
      if (typeof statement !== 'object' || statement === null || !binaryLogTrustStatementRegistry.has(statement))
        throw new MigrationAdministrationPolicyError();
      statementData = binaryLogTrustStatementRegistry.get(statement);
      if (statementData === undefined) throw new MigrationAdministrationPolicyError();
      assertSetBinaryLogTrustSql(statementData.sql);
    } catch {
      throw new MigrationAdministrationInputError();
    }

    let submitted = false;
    try {
      submitted = true;
      const [result] = await pool.query({ sql: statementData.sql, timeout: config.queryTimeoutMs });
      return normalizeCreateTableResult(result, 0);
    } catch (error) {
      if (isQueryTimeout(error) || isTransportLoss(error) || safeInstanceOf(error, DdlResultError))
        throw new MigrationAdministrationExecutionError(submitted);
      if (safeInstanceOf(error, MigrationAdministrationInputError)) throw error;
      throw new MigrationAdministrationDriverError(safeMigrationAdministrationDriverCode(error), submitted);
    }
  }

  const ddl: DdlConnectionLayer = Object.freeze({
    async executeCheckConstraint(operation: CheckOperation, value: ReturnType<typeof normalizeCheck>) {
      const input = normalizeCheck(operation, value);
      const statement = Object.freeze({}) as CheckStatement;
      ddlStatementRegistry.set(statement, Object.freeze({ operation, input, sql: checkSql(operation, input) }));
      return executeDdlWithOperationId(statement, operation);
    },
    async executeCreateSchema(statement: CreateSchemaStatement): Promise<CreateTableExecutionResult> {
      const [result] = await executeDdlWithOperationId(statement, 'create_schema');
      return result;
    },
    executeCreateSchemaWithOperationId: (statement: CreateSchemaStatement) => executeDdlWithOperationId(statement, 'create_schema'),
    async executeCreateTable(statement: CreateTableStatement): Promise<CreateTableExecutionResult> {
      const [result] = await executeDdlWithOperationId(statement, 'create_table');
      return result;
    },
    executeCreateTableWithOperationId: (statement: CreateTableStatement) => executeDdlWithOperationId(statement, 'create_table'),
    async executeCreateView(statement: CreateViewStatement): Promise<CreateTableExecutionResult> {
      const [result] = await executeDdlWithOperationId(statement, 'create_view');
      return result;
    },
    executeCreateViewWithOperationId: (statement: CreateViewStatement) => executeDdlWithOperationId(statement, 'create_view'),
    async executeCreateIndex(statement: CreateIndexStatement): Promise<CreateTableExecutionResult> {
      const [result] = await executeDdlWithOperationId(statement, 'create_index');
      return result;
    },
    executeCreateIndexWithOperationId: (statement: CreateIndexStatement) => executeDdlWithOperationId(statement, 'create_index'),
    async executeCreateUniqueIndex(statement: CreateUniqueIndexStatement): Promise<CreateTableExecutionResult> {
      const [result] = await executeDdlWithOperationId(statement, 'create_unique_index');
      return result;
    },
    executeCreateUniqueIndexWithOperationId: (statement: CreateUniqueIndexStatement) => executeDdlWithOperationId(statement, 'create_unique_index'),
    async executeDropIndex(statement: DropIndexStatement): Promise<CreateTableExecutionResult> {
      const [result] = await executeDdlWithOperationId(statement, 'drop_index');
      return result;
    },
    executeDropIndexWithOperationId: (statement: DropIndexStatement, verify?: () => Promise<void>) =>
      executeDdlWithOperationId(statement, 'drop_index', verify),
    async executeDropTable(statement: DropTableStatement): Promise<CreateTableExecutionResult> {
      const [result] = await executeDdlWithOperationId(statement, 'drop_table');
      return result;
    },
    executeDropTableWithOperationId: (statement: DropTableStatement, verify?: () => Promise<void>, preflight?: DdlPreflight) =>
      executeDdlWithOperationId(statement, 'drop_table', verify, preflight),
    async executeDropSchema(statement: DropSchemaStatement): Promise<CreateTableExecutionResult> {
      const [result] = await executeDdlWithOperationId(statement, 'drop_schema');
      return result;
    },
    executeDropSchemaWithOperationId: (statement: DropSchemaStatement) => executeDdlWithOperationId(statement, 'drop_schema'),
    async executeTruncateTable(statement: TruncateTableStatement): Promise<CreateTableExecutionResult> {
      const [result] = await executeDdlWithOperationId(statement, 'truncate_table');
      return result;
    },
    executeTruncateTableWithOperationId: (statement: TruncateTableStatement, verify?: () => Promise<void>, preflight?: DdlPreflight) =>
      executeDdlWithOperationId(statement, 'truncate_table', verify, preflight),
    async executeDropView(statement: DropViewStatement): Promise<CreateTableExecutionResult> {
      const [result] = await executeDdlWithOperationId(statement, 'drop_view');
      return result;
    },
    executeDropViewWithOperationId: (statement: DropViewStatement, verify?: () => Promise<void>) =>
      executeDdlWithOperationId(statement, 'drop_view', verify),
    async executeAlterTableDropForeignKey(statement: AlterTableDropForeignKeyStatement): Promise<CreateTableExecutionResult> {
      const [result] = await executeDdlWithOperationId(statement, 'alter_table_drop_foreign_key');
      return result;
    },
    executeAlterTableDropForeignKeyWithOperationId: (statement: AlterTableDropForeignKeyStatement) =>
      executeDdlWithOperationId(statement, 'alter_table_drop_foreign_key'),
    async executeAlterTableDropColumn(statement: AlterTableDropColumnStatement): Promise<CreateTableExecutionResult> {
      const [result] = await executeDdlWithOperationId(statement, 'alter_table_drop_column');
      return result;
    },
    executeAlterTableDropColumnWithOperationId: (statement: AlterTableDropColumnStatement, verify?: () => Promise<void>) =>
      executeDdlWithOperationId(statement, 'alter_table_drop_column', verify),
    async executeAlterTableAddColumn(statement: AlterTableAddColumnStatement): Promise<CreateTableExecutionResult> {
      const [result] = await executeDdlWithOperationId(statement, 'alter_table_add_column');
      return result;
    },
    executeAlterTableAddColumnWithOperationId: (statement: AlterTableAddColumnStatement) =>
      executeDdlWithOperationId(statement, 'alter_table_add_column'),
    async executeAlterTableAddForeignKey(statement: AlterTableAddForeignKeyStatement): Promise<CreateTableExecutionResult> {
      const [result] = await executeDdlWithOperationId(statement, 'alter_table_add_foreign_key');
      return result;
    },
    executeAlterTableAddForeignKeyWithOperationId: (statement: AlterTableAddForeignKeyStatement) =>
      executeDdlWithOperationId(statement, 'alter_table_add_foreign_key'),
    async executeAlterTableModifyColumn(statement: AlterTableModifyColumnStatement): Promise<CreateTableExecutionResult> {
      const [result] = await executeDdlWithOperationId(statement, 'alter_table_modify_column');
      return result;
    },
    executeAlterTableModifyColumnWithOperationId: (statement: AlterTableModifyColumnStatement, verify?: () => Promise<void>) =>
      executeDdlWithOperationId(statement, 'alter_table_modify_column', verify),
    async executeAlterTableRenameColumn(statement: AlterTableRenameColumnStatement): Promise<CreateTableExecutionResult> {
      const [result] = await executeDdlWithOperationId(statement, 'alter_table_rename_column');
      return result;
    },
    executeAlterTableRenameColumnWithOperationId: (statement: AlterTableRenameColumnStatement) =>
      executeDdlWithOperationId(statement, 'alter_table_rename_column'),
    async executeRenameTable(statement: RenameTableStatement): Promise<CreateTableExecutionResult> {
      const [result] = await executeDdlWithOperationId(statement, 'rename_table');
      return result;
    },
    executeRenameTableWithOperationId: (statement: RenameTableStatement) => executeDdlWithOperationId(statement, 'rename_table'),
  });

  const migrationAdministration: MigrationAdministrationConnectionLayer = Object.freeze({
    executeCreateAppendOnlyTrigger,
    executeCreateMigrationPrincipal,
    executeGrantMigrationPrivileges,
    executeRevokeMigrationPrivileges,
    executeSetBinaryLogTrust,
  });

  return Object.freeze({
    queryTimeoutMs: config.queryTimeoutMs,
    queryOptions: () => queryOptions,
    async query<T extends QueryResult>(
      options: Readonly<{ sql: string; timeout: number }>,
      values?: QueryValues,
    ): Promise<[T, import('mysql2').FieldPacket[]]> {
      assertReadOnlySql(options.sql);

      try {
        return await pool.query<T>(options, values);
      } catch (error) {
        if (isQueryTimeout(error)) {
          throw new QueryTimeoutError();
        }

        if (isTransportLoss(error)) {
          throw new ReadOnlyQueryError('MYSQL_QUERY_CONNECTION_FAILED');
        }

        if (hasDriverCode(error, READ_ONLY_QUERY_AUTHORIZATION_CODES)) {
          throw new ReadOnlyQueryError('MYSQL_QUERY_AUTHORIZATION_DENIED');
        }

        throw new ReadOnlyQueryError('MYSQL_QUERY_EXECUTION_FAILED');
      }
    },
    executeApprovedSql: (sql: string) => executeApprovedSql(pool, sql, config.queryTimeoutMs),
    dml,
    ddl,
    migrationAdministration,
    async verifyConnection(): Promise<void> {
      await verifyConnection(pool);
    },
    async close(): Promise<void> {
      try {
        await pool.end();
      } catch {
        throw new ConnectionError('MySQL connections could not be closed cleanly.');
      }
    },
  }) as ConnectionLayerBundle;
}

export async function verifyConnection(pool: Pick<Pool, 'getConnection'>): Promise<void> {
  let connection: Awaited<ReturnType<Pool['getConnection']>>;

  try {
    connection = await pool.getConnection();
  } catch (error) {
    throw new VerifyConfigConnectionError(verifyConfigConnectionCode(error));
  }

  try {
    connection.release();
  } catch {
    throw new ConnectionError('MySQL connection cleanup failed.');
  }
}
