import assert from 'node:assert/strict';

import mysql from 'mysql2/promise';

export async function runE2eSuite(connectionOptions) {
  let connection;

  try {
    connection = await mysql.createConnection(connectionOptions);
    const [rows] = await connection.query('SELECT 1 AS healthy');
    assert.deepEqual(rows, [{ healthy: 1 }]);
  } catch {
    throw new Error('The local MySQL E2E runtime did not accept its isolated connection.');
  } finally {
    await connection?.end().catch(() => undefined);
  }
}
