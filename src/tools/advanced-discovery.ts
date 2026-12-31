import { randomUUID } from 'node:crypto';

import type { McpServer, StandardSchemaWithJSON } from '@modelcontextprotocol/server';

import type { ConnectionLayer } from '../db/pool.js';

import { inspect, invalid, output, shape, type Row } from './diagnostic-contract.js';
import { consumeCursor, CURSOR_PATTERN, isIdentifier, issueCursor } from './discovery.js';
import { registerSchemaGraph } from './schema-graph.js';

type Input = { schema: string; cursor?: string; term?: string; kind?: string; table?: string };
const kinds = ['TABLE', 'VIEW', 'COLUMN', 'TRIGGER', 'FUNCTION', 'PROCEDURE', 'EVENT'];
const identifier = { type: 'string', minLength: 1, maxLength: 64 };
const cursor = { type: 'string', pattern: CURSOR_PATTERN };
const cursorPattern = new RegExp(CURSOR_PATTERN, 'u');
type Mode = 'search' | 'list' | 'dependencies';

function input(mode: Mode): StandardSchemaWithJSON<Input> {
  const properties: Row = { schema: identifier, cursor };
  const required = ['schema'];
  if (mode === 'search') {
    properties.term = identifier;
    properties.kind = { enum: kinds };
    required.push('term');
  } else if (mode === 'dependencies') {
    properties.table = identifier;
    required.push('table');
  }
  const schema = () => ({ type: 'object', additionalProperties: false, properties, required });
  return {
    '~standard': {
      version: 1,
      vendor: 'mysql-mcp-server',
      validate(value) {
        const issue = { issues: [{ message: 'Invalid discovery arguments. Check identifiers, filters and page cursor.' }] };
        if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some((key) => !Object.hasOwn(properties, key)))
          return issue;
        const args = value as Input;
        if (!isIdentifier(args.schema) || (args.cursor !== undefined && (typeof args.cursor !== 'string' || !cursorPattern.test(args.cursor))))
          return issue;
        if (mode === 'search' && (!isIdentifier(args.term) || !args.term.trim() || (args.kind !== undefined && !kinds.includes(args.kind))))
          return issue;
        if (mode === 'dependencies' && !isIdentifier(args.table)) return issue;
        return { value: args };
      },
      jsonSchema: { input: schema, output: schema },
    },
  };
}

// Only the fixed catalog below supplies SQL fragments. Object names and filters are bound values.
const sources = [
  ['TABLE', 'TABLE_NAME', 'NULL', 'TABLES', 'TABLE_SCHEMA', " AND TABLE_TYPE = 'BASE TABLE'"],
  ['VIEW', 'TABLE_NAME', 'NULL', 'VIEWS', 'TABLE_SCHEMA', ''],
  ['COLUMN', 'COLUMN_NAME', 'TABLE_NAME', 'COLUMNS', 'TABLE_SCHEMA', ''],
  ['TRIGGER', 'TRIGGER_NAME', 'EVENT_OBJECT_TABLE', 'TRIGGERS', 'TRIGGER_SCHEMA', ''],
  ['FUNCTION', 'ROUTINE_NAME', 'NULL', 'ROUTINES', 'ROUTINE_SCHEMA', " AND ROUTINE_TYPE = 'FUNCTION'"],
  ['PROCEDURE', 'ROUTINE_NAME', 'NULL', 'ROUTINES', 'ROUTINE_SCHEMA', " AND ROUTINE_TYPE = 'PROCEDURE'"],
  ['EVENT', 'EVENT_NAME', 'NULL', 'EVENTS', 'EVENT_SCHEMA', ''],
] as const;

function search(args: Input) {
  const selected = sources.filter(([kind]) => args.kind === undefined || kind === args.kind);
  const parts = selected.map(
    ([kind, name, parent, source, schema, extra]) =>
      `SELECT '${kind}' AS objectKind, ${name} AS objectName, ${parent} AS tableName
 FROM information_schema.${source} WHERE ${schema} = ?${extra} AND LOCATE(LOWER(?), LOWER(${name})) > 0`,
  );
  return {
    sql: `SELECT objectKind, objectName, tableName FROM (${parts.join(' UNION ALL ')}) AS matchesFound
 ORDER BY objectKind, HEX(objectName), HEX(tableName)`,
    values: selected.flatMap(() => [args.schema, args.term!]),
  };
}

const dependenciesSql = `SELECT DISTINCT relationKind, directionName, relatedSchema, relatedName, constraintName FROM (
 SELECT 'FOREIGN_KEY' AS relationKind, 'OUTBOUND' AS directionName, REFERENCED_TABLE_SCHEMA AS relatedSchema,
 REFERENCED_TABLE_NAME AS relatedName, CONSTRAINT_NAME AS constraintName
 FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND REFERENCED_TABLE_NAME IS NOT NULL
 UNION ALL SELECT 'FOREIGN_KEY','INBOUND', TABLE_SCHEMA,TABLE_NAME,CONSTRAINT_NAME
 FROM information_schema.KEY_COLUMN_USAGE WHERE REFERENCED_TABLE_SCHEMA = ? AND REFERENCED_TABLE_NAME = ?
 UNION ALL SELECT 'VIEW_REFERENCE','OUTBOUND',TABLE_SCHEMA,TABLE_NAME,NULL
 FROM information_schema.VIEW_TABLE_USAGE WHERE VIEW_SCHEMA = ? AND VIEW_NAME = ?
 UNION ALL SELECT 'VIEW_REFERENCE','INBOUND',VIEW_SCHEMA,VIEW_NAME,NULL
 FROM information_schema.VIEW_TABLE_USAGE WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
 UNION ALL SELECT 'TRIGGER','INBOUND',TRIGGER_SCHEMA,TRIGGER_NAME,NULL
 FROM information_schema.TRIGGERS WHERE EVENT_OBJECT_SCHEMA = ? AND EVENT_OBJECT_TABLE = ?
 ) AS dependencies ORDER BY relationKind, directionName, relatedSchema, relatedName, constraintName`;

type Fields = Record<string, 'identifier' | 'optional' | readonly string[]>;
type Definition = {
  name: string;
  description: string;
  mode: Mode;
  fields: Fields;
  query: (args: Input) => { sql: string; values: string[] };
};
const definitions: Definition[] = [
  {
    name: 'search_database_objects',
    description:
      'Find literal case-insensitive name fragments in one schema. Optionally restrict kind. tableName identifies the parent of a column or trigger.',
    mode: 'search',
    fields: { objectKind: kinds, objectName: 'identifier', tableName: 'optional' },
    query: search,
  },
  {
    name: 'inspect_dependencies',
    description:
      'List direct dependencies of a table or view. INBOUND objects depend on the target. Includes visible foreign keys, view references and trigger attachments only.',
    mode: 'dependencies',
    fields: {
      relationKind: ['FOREIGN_KEY', 'VIEW_REFERENCE', 'TRIGGER'],
      directionName: ['INBOUND', 'OUTBOUND'],
      relatedSchema: 'identifier',
      relatedName: 'identifier',
      constraintName: 'optional',
    },
    query: ({ schema, table }) => ({ sql: dependenciesSql, values: Array.from({ length: 5 }, () => [schema, table!]).flat() }),
  },
  {
    name: 'list_views',
    description: 'List visible views with their updatability and check option.',
    mode: 'list',
    fields: { viewName: 'identifier', updatable: ['YES', 'NO'], checkOption: ['NONE', 'LOCAL', 'CASCADED'] },
    query: ({ schema }) => ({
      sql: 'SELECT TABLE_NAME AS viewName, IS_UPDATABLE AS updatable, CHECK_OPTION AS checkOption FROM information_schema.VIEWS WHERE TABLE_SCHEMA = ? ORDER BY HEX(TABLE_NAME)',
      values: [schema],
    }),
  },
  {
    name: 'list_triggers',
    description: 'List visible triggers with table, timing and event. No trigger bodies.',
    mode: 'list',
    fields: { triggerName: 'identifier', tableName: 'identifier', actionTiming: ['BEFORE', 'AFTER'], actionEvent: ['INSERT', 'UPDATE', 'DELETE'] },
    query: ({ schema }) => ({
      sql: 'SELECT TRIGGER_NAME AS triggerName, EVENT_OBJECT_TABLE AS tableName, ACTION_TIMING AS actionTiming, EVENT_MANIPULATION AS actionEvent FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ? ORDER BY HEX(TRIGGER_NAME)',
      values: [schema],
    }),
  },
  {
    name: 'list_routines',
    description: 'List visible functions and procedures with declared data access and determinism.',
    mode: 'list',
    fields: {
      routineName: 'identifier',
      routineType: ['FUNCTION', 'PROCEDURE'],
      dataAccess: ['NO SQL', 'CONTAINS SQL', 'READS SQL DATA', 'MODIFIES SQL DATA'],
      isDeterministic: ['YES', 'NO'],
    },
    query: ({ schema }) => ({
      sql: 'SELECT ROUTINE_NAME AS routineName, ROUTINE_TYPE AS routineType, SQL_DATA_ACCESS AS dataAccess, IS_DETERMINISTIC AS isDeterministic FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ? ORDER BY HEX(ROUTINE_NAME), ROUTINE_TYPE',
      values: [schema],
    }),
  },
  {
    name: 'list_events',
    description: 'List scheduled events with schedule type and status. No event bodies.',
    mode: 'list',
    fields: {
      eventName: 'identifier',
      eventType: ['ONE TIME', 'RECURRING'],
      eventStatus: ['ENABLED', 'DISABLED', 'SLAVESIDE_DISABLED', 'REPLICA_SIDE_DISABLED'],
    },
    query: ({ schema }) => ({
      sql: 'SELECT EVENT_NAME AS eventName, EVENT_TYPE AS eventType, STATUS AS eventStatus FROM information_schema.EVENTS WHERE EVENT_SCHEMA = ? ORDER BY HEX(EVENT_NAME)',
      values: [schema],
    }),
  },
];

function project(row: Row, fields: Fields) {
  const result: Row = {};
  for (const [name, rule] of Object.entries(fields)) {
    const value = row[name];
    if (rule === 'optional' && value === null) {
      result[name] = null;
      continue;
    }
    if (!isIdentifier(value) || (typeof rule !== 'string' && !rule.includes(value))) invalid();
    result[name] = value;
  }
  return result;
}

function pageSchema(fields: Fields) {
  const props = Object.fromEntries(
    Object.entries(fields).map(([name, rule]) => [
      name,
      rule === 'identifier' ? identifier : rule === 'optional' ? { anyOf: [identifier, { type: 'null' }] } : { enum: rule },
    ]),
  );
  return output({ metadata: { type: 'array', maxItems: 50, items: shape(props) }, nextCursor: { anyOf: [cursor, { type: 'null' }] } });
}

export function registerAdvancedDiscovery(server: McpServer, mysql: ConnectionLayer) {
  const instance = randomUUID();
  for (const { name, description, mode, fields, query } of definitions) {
    server.registerTool(
      name,
      {
        description,
        inputSchema: input(mode),
        outputSchema: pageSchema(fields),
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      },
      async (args) => {
        const scope = JSON.stringify([instance, name, args.schema, args.term, args.kind, args.table]);
        const after = consumeCursor(args.cursor, 'objects', scope);
        if (after === null) return { isError: true, content: [{ type: 'text' as const, text: 'Invalid or expired cursor. Restart discovery.' }] };
        const offset = Number(after ?? 0);
        const { sql, values } = query(args);
        return inspect(
          mysql,
          sql + ' LIMIT 51 OFFSET ?',
          (rows) => {
            if (rows.length > 51) invalid();
            const metadata = rows.slice(0, 50).map((row) => project(row, fields));
            return { metadata, nextCursor: rows.length > 50 ? issueCursor('objects', String(offset + 50), scope) : null };
          },
          [...values, offset],
        );
      },
    );
  }
  registerSchemaGraph(server, mysql);
}
