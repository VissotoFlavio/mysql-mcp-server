import type { StandardSchemaWithJSON } from '@modelcontextprotocol/server';
import type { RowDataPacket } from 'mysql2';

import { QueryTimeoutError, ReadOnlyQueryError, type ConnectionLayer } from '../db/pool.js';

export type Row = Record<string, unknown>;
const emptySchema = () => ({ type: 'object', properties: {}, additionalProperties: false });
export const noArguments: StandardSchemaWithJSON<Record<string, never>> = {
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

export function invalid(): never {
  throw new Error('Unavailable diagnostic metadata.');
}

export function count(value: unknown): number {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^(0|[1-9][0-9]{0,15})$/u.test(value))) invalid();
  const result = Number(value);
  return Number.isSafeInteger(result) && result >= 0 ? result : invalid();
}

export function optionalCount(value: unknown) {
  return value === null ? null : count(value);
}

export const numeric = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
export const nullable = { anyOf: [numeric, { type: 'null' }] };

export function shape(properties: Row) {
  return { type: 'object', properties, required: Object.keys(properties), additionalProperties: false };
}

export function output(properties: Row): StandardSchemaWithJSON<Row> {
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

export async function inspect(mysql: ConnectionLayer, sql: string, project: (rows: Row[]) => Row, values: (string | number)[] = []) {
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
