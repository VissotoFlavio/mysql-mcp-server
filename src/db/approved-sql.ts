import { randomUUID } from 'node:crypto';

import type { Connection, FieldPacket } from 'mysql2';
import type { Pool } from 'mysql2/promise';

import { MAX_QUERY_RESPONSE_BYTES, MAX_QUERY_RESULTS } from './result-limits.js';

// Use the event API so an unrestricted SELECT is never buffered in full.
function collect(connection: Connection, sql: string, timeout: number) {
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const rows: unknown[] = [];
    const columns: string[] = [];
    let bytes = 0;
    let truncated = false;
    let affectedRows = 0;
    let insertId: string | undefined;
    const query = connection.query({ sql, timeout, rowsAsArray: true });
    query.on('error', reject);
    query.on('fields', (fields: unknown) => {
      if (columns.length || !Array.isArray(fields)) return;
      for (const field of fields as FieldPacket[]) {
        bytes += Buffer.byteLength(JSON.stringify(field.name)) + 1;
        if (bytes > MAX_QUERY_RESPONSE_BYTES - 1024) {
          truncated = true;
          break;
        }
        columns.push(field.name);
      }
    });
    query.on('result', (row, index) => {
      if (!Array.isArray(row)) {
        affectedRows += Number(row.affectedRows);
        if (row.insertId) insertId = String(row.insertId);
        return;
      }
      if (index !== 0 || truncated || rows.length >= MAX_QUERY_RESULTS) {
        truncated = true;
        return;
      }
      try {
        bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
        if (bytes > MAX_QUERY_RESPONSE_BYTES - 1024) truncated = true;
        else rows.push(row);
      } catch {
        truncated = true;
      }
    });
    query.on('end', () => resolve({ columns, rows, affectedRows, insertId, truncated }));
  });
}

export async function executeApprovedSql(pool: Pool, sql: string, timeout: number) {
  const operationId = randomUUID();
  const audit = (phase: string) =>
    process.stderr.write(JSON.stringify({ event: 'sql_attempt', operationId, phase, timestamp: new Date().toISOString() }) + '\n');
  const connection = await pool.getConnection();
  try {
    audit('started');
    // mysql2/promise exposes the underlying event-based connection on the lease.
    const result = await collect(connection.connection as unknown as Connection, sql, timeout);
    audit('completed');
    return { operationId, ...result };
  } catch {
    audit('failed_or_unknown');
    throw new Error('MySQL statement failed or its outcome is unknown.');
  } finally {
    connection.destroy();
  }
}
