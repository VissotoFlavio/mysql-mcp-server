import type { McpServer, StandardSchemaWithJSON } from '@modelcontextprotocol/server';
import type { RowDataPacket } from 'mysql2';

import { QueryTimeoutError, ReadOnlyQueryError, type ConnectionLayer } from '../db/pool.js';

import { relationsInputSchema } from './discovery.js';

type Row = Record<string, unknown>;
const emptySchema = () => ({ type: 'object', properties: {}, additionalProperties: false });
const noArguments: StandardSchemaWithJSON<Record<string, never>> = {
  '~standard': {
    version: 1,
    vendor: 'mysql-mcp-server',
    validate(value) {
      if (typeof value !== 'object' || !value || Array.isArray(value) || Reflect.ownKeys(value).length)
        return { issues: [{ message: 'Expected an empty object.' }] };
      return { value: {} as Record<string, never> };
    },
    jsonSchema: { input: emptySchema, output: emptySchema },
  },
};

function invalid(): never {
  throw new Error('Unavailable diagnostic metadata.');
}

function count(value: unknown): number {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^(0|[1-9][0-9]{0,15})$/u.test(value))) invalid();
  const result = Number(value);
  return Number.isSafeInteger(result) && result >= 0 ? result : invalid();
}

function optionalCount(value: unknown) {
  return value === null ? null : count(value);
}

function single(rows: Row[]) {
  return rows.length === 1 && rows[0] ? rows[0] : invalid();
}

function page(rows: Row[], project: (row: Row) => Row) {
  if (rows.length > 51) invalid();
  return { items: rows.slice(0, 50).map(project), hasMore: rows.length > 50 };
}

const counters = {
  uptimeSeconds: 'Uptime',
  connected: 'Threads_connected',
  running: 'Threads_running',
  slowQueries: 'Slow_queries',
  lockWaits: 'Innodb_row_lock_current_waits',
  bufferPages: 'Innodb_buffer_pool_pages_total',
  freeBufferPages: 'Innodb_buffer_pool_pages_free',
};

// Only compile constants defined above. The client cannot supply status names.
const projections = Object.entries(counters).map(([alias, name]) => `MAX(CASE WHEN VARIABLE_NAME = '${name}' THEN VARIABLE_VALUE END) AS ${alias}`);
const healthSql = `SELECT VERSION() AS serverVersion, @@GLOBAL.max_connections AS maxConnections,
  (SELECT COUNT(*) FROM information_schema.INNODB_TRX LIMIT 1) AS transactions,
  ${projections.join(', ')}
  FROM performance_schema.global_status LIMIT 1`;

function health(rows: Row[]) {
  const row = single(rows);
  const version = typeof row.serverVersion === 'string' && /^(\d{1,3}\.\d{1,3}\.\d{1,3})(?:[-+]|$)/u.exec(row.serverVersion);
  if (!version) invalid();
  const metrics = Object.fromEntries(Object.keys(counters).map((key) => [key, count(row[key])]));
  const maxConnections = count(row.maxConnections);
  const connected = count(row.connected);
  const alerts: string[] = [];
  if (connected >= maxConnections * 0.9) alerts.push('REVIEW_CONNECTION_USAGE');
  if (count(row.lockWaits) > 0) alerts.push('INSPECT_LOCK_WAITS');
  return {
    version: version[1],
    ...metrics,
    transactions: count(row.transactions),
    maxConnections,
    availableConnections: Math.max(0, maxConnections - connected),
    alerts,
  };
}

const statsSql = `SELECT TABLE_ROWS AS estimatedRows, DATA_LENGTH AS dataBytes, INDEX_LENGTH AS indexBytes
  FROM information_schema.TABLES
  WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND TABLE_TYPE = 'BASE TABLE' LIMIT 2`;

function stats(rows: Row[]) {
  const row = single(rows);
  return { estimatedRows: optionalCount(row.estimatedRows), dataBytes: optionalCount(row.dataBytes), indexBytes: optionalCount(row.indexBytes) };
}

const locksSql = `SELECT REQUESTING_THREAD_ID AS waitingThread, BLOCKING_THREAD_ID AS blockingThread
  FROM performance_schema.data_lock_waits WHERE ENGINE = 'INNODB'
  ORDER BY REQUESTING_THREAD_ID, BLOCKING_THREAD_ID LIMIT 51`;

function locks(rows: Row[]) {
  return page(rows, (row) => ({ waitingThread: optionalCount(row.waitingThread), blockingThread: optionalCount(row.blockingThread) }));
}

const activeSql = `SELECT THREAD_ID AS threadId, PROCESSLIST_TIME AS stateSeconds, PROCESSLIST_COMMAND AS commandType
  FROM performance_schema.threads
  WHERE TYPE = 'FOREGROUND' AND PROCESSLIST_COMMAND IN ('Query', 'Execute')
  AND PROCESSLIST_ID <> CONNECTION_ID()
  ORDER BY PROCESSLIST_TIME DESC, THREAD_ID LIMIT 51`;

function active(rows: Row[]) {
  return page(rows, (row) => ({
    threadId: count(row.threadId),
    stateSeconds: optionalCount(row.stateSeconds),
    command: row.commandType === 'Query' || row.commandType === 'Execute' ? row.commandType : invalid(),
  }));
}

// Match the quoted account, splitting on the last @. Never fetch account or host fields.
const host = "SUBSTRING_INDEX(CURRENT_USER(), '@', -1)";
const grantee = `CAST(GRANTEE AS BINARY) = CAST(CONCAT(QUOTE(LEFT(CURRENT_USER(), CHAR_LENGTH(CURRENT_USER()) - CHAR_LENGTH(${host}) - 1)), '@', QUOTE(${host})) AS BINARY)`;
const privileges = [
  'SELECT',
  'INSERT',
  'UPDATE',
  'DELETE',
  'CREATE',
  'ALTER',
  'DROP',
  'INDEX',
  'REFERENCES',
  'EXECUTE',
  'SHOW VIEW',
  'PROCESS',
  'CREATE VIEW',
  'TRIGGER',
  'EVENT',
];
const permissionSql = `SELECT grantScope, privilegeName FROM (
  SELECT 'global' AS grantScope, PRIVILEGE_TYPE AS privilegeName
  FROM information_schema.USER_PRIVILEGES WHERE ${grantee}
  AND PRIVILEGE_TYPE IN ('${privileges.join("','")}')
  UNION ALL SELECT 'schema' AS grantScope, PRIVILEGE_TYPE AS privilegeName
  FROM information_schema.SCHEMA_PRIVILEGES WHERE ${grantee} AND TABLE_SCHEMA = DATABASE()
  AND PRIVILEGE_TYPE IN ('${privileges.join("','")}')
  ) AS visibleGrants LIMIT 51`;

function permissions(rows: Row[]) {
  return page(rows, (row) => ({
    scope: row.grantScope === 'global' || row.grantScope === 'schema' ? row.grantScope : invalid(),
    privilege: typeof row.privilegeName === 'string' && privileges.includes(row.privilegeName) ? row.privilegeName : invalid(),
  }));
}

const numeric = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const nullable = { anyOf: [numeric, { type: 'null' }] };

function shape(properties: Row) {
  return { type: 'object', properties, required: Object.keys(properties), additionalProperties: false };
}

function output(properties: Row): StandardSchemaWithJSON<Row> {
  const schema = () => shape(properties);
  return {
    '~standard': {
      version: 1,
      vendor: 'mysql-mcp-server',
      validate(value) {
        // The projections validate individual values before constructing these records.
        if (
          typeof value !== 'object' ||
          !value ||
          Array.isArray(value) ||
          Object.keys(value).length !== Object.keys(properties).length ||
          !Object.keys(properties).every((key) => Object.hasOwn(value, key))
        )
          return { issues: [{ message: 'Invalid diagnostic response.' }] };
        return { value: value as Row };
      },
      jsonSchema: { input: schema, output: schema },
    },
  };
}

function listOutput(properties: Row) {
  return output({ items: { type: 'array', maxItems: 50, items: shape(properties) }, hasMore: { type: 'boolean' } });
}

const outputs = {
  inspect_database_health: output({
    version: { type: 'string', maxLength: 11 },
    ...Object.fromEntries(Object.keys(counters).map((key) => [key, numeric])),
    transactions: numeric,
    maxConnections: numeric,
    availableConnections: numeric,
    alerts: { type: 'array', maxItems: 2, items: { enum: ['REVIEW_CONNECTION_USAGE', 'INSPECT_LOCK_WAITS'] } },
  }),
  inspect_table_stats: output({ estimatedRows: nullable, dataBytes: nullable, indexBytes: nullable }),
  inspect_locks: listOutput({ waitingThread: nullable, blockingThread: nullable }),
  inspect_active_queries: listOutput({ threadId: numeric, stateSeconds: nullable, command: { enum: ['Query', 'Execute'] } }),
  inspect_permissions: listOutput({ scope: { enum: ['global', 'schema'] }, privilege: { enum: privileges } }),
};

async function inspect(mysql: ConnectionLayer, sql: string, project: (rows: Row[]) => Row, values: string[] = []) {
  try {
    const [rows] = await mysql.query<RowDataPacket[]>({ sql, timeout: mysql.queryTimeoutMs }, values);
    if (!Array.isArray(rows)) invalid();
    const structuredContent = project(rows);
    return { structuredContent, content: [{ type: 'text' as const, text: JSON.stringify(structuredContent) }] };
  } catch (error) {
    const code =
      error instanceof ReadOnlyQueryError ? error.code : error instanceof QueryTimeoutError ? 'MYSQL_QUERY_TIMEOUT' : 'MYSQL_DIAGNOSTIC_UNAVAILABLE';
    const message = 'Diagnostic unavailable. Check server support, visibility and permissions.';
    return { isError: true, structuredContent: { code, message }, content: [{ type: 'text' as const, text: message }] };
  }
}

export function registerDiagnosticTools(server: McpServer, mysql: ConnectionLayer) {
  const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
  const tools = [
    ['inspect_database_health', 'Inspect global status, connection capacity, InnoDB transactions and pressure alerts.', healthSql, health],
    ['inspect_locks', 'List up to 50 InnoDB lock wait edges by Performance Schema thread ID.', locksSql, locks],
    ['inspect_active_queries', 'List up to 50 other foreground queries by time in current state, without SQL or identities.', activeSql, active],
    [
      'inspect_permissions',
      'List selected direct global and current-schema privileges. Excludes roles and object grants. Absence does not imply denial.',
      permissionSql,
      permissions,
    ],
  ] as const;
  for (const [name, description, sql, project] of tools) {
    server.registerTool(name, { description, inputSchema: noArguments, outputSchema: outputs[name], annotations }, async () =>
      inspect(mysql, sql, project),
    );
  }
  server.registerTool(
    'inspect_table_stats',
    {
      description: 'Inspect estimated row count and data and index bytes for one visible base table.',
      inputSchema: relationsInputSchema,
      outputSchema: outputs.inspect_table_stats,
      annotations,
    },
    async ({ schema, table }) => inspect(mysql, statsSql, stats, [schema, table]),
  );
}
