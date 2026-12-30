import assert from 'node:assert/strict';
import test from 'node:test';

import { InMemoryTransport, LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/server';

import { assertBoundedSelectSql } from '../../src/db/sql-policy.js';
import { createMcpApplication } from '../../src/server.js';

import { validEnvironment } from './fixtures.js';

interface JsonRpcResponse {
  readonly id: number;
  readonly result?: Record<string, unknown>;
}

interface MetadataRow {
  readonly schemaName: string;
  readonly tableName?: string;
  readonly tableType?: string;
}

interface DescriptionRow extends MetadataRow {
  readonly tableName: string;
  readonly tableType: string;
  readonly columnName: string;
  readonly dataType: string;
  readonly isNullable: 'YES' | 'NO';
  readonly columnKey: string;
}

function createApplication(query: (...args: unknown[]) => Promise<unknown>) {
  return createMcpApplication({
    environment: validEnvironment(),
    driver: {
      createPool() {
        return {
          query,
          async end() {},
        } as never;
      },
    },
  });
}

async function connect(application: ReturnType<typeof createMcpApplication>) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const responses = new Map<number, JsonRpcResponse>();
  const pending = new Map<number, (response: JsonRpcResponse) => void>();
  let requestId = 0;

  clientTransport.onmessage = (message) => {
    if (typeof message === 'object' && message !== null && 'id' in message && typeof message.id === 'number') {
      const response = message as JsonRpcResponse;
      responses.set(response.id, response);
      pending.get(response.id)?.(response);
      pending.delete(response.id);
    }
  };

  await application.server.connect(serverTransport);
  await clientTransport.start();

  const request = async (method: string, params: Record<string, unknown>) => {
    const id = ++requestId;
    const response = new Promise<JsonRpcResponse>((resolve) => pending.set(id, resolve));
    await clientTransport.send({ jsonrpc: '2.0', id, method, params } as never);
    return response;
  };

  await request('initialize', {
    protocolVersion: LATEST_PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: 'unit-test', version: '1.0.0' },
  });
  await clientTransport.send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} } as never);

  return { request, close: () => application.close() };
}

function toolText(response: JsonRpcResponse): string {
  const content = response.result?.content as ReadonlyArray<{ readonly type: string; readonly text: string }>;
  assert.equal(content[0]?.type, 'text');
  return content[0].text;
}

function toolMetadata(response: JsonRpcResponse): readonly Record<string, unknown>[] {
  const structuredContent = response.result?.structuredContent as { readonly metadata?: readonly Record<string, unknown>[] };
  assert(Array.isArray(structuredContent.metadata));
  return structuredContent.metadata;
}

test('diagnostics use bounded policy-checked reads and project only allowed fields', async () => {
  let rows: unknown[] = [];
  const calls: string[] = [];
  const client = await connect(
    createApplication(async (options, values) => {
      const { sql, timeout } = options as { sql: string; timeout: number };
      assert(timeout > 0);
      assertBoundedSelectSql(sql, 100);
      assert.match(sql, /^SELECT .*LIMIT (1|2|51)$/su);
      assert.doesNotMatch(sql, /secret|PROCESSLIST_INFO|LOCK_DATA|;/iu);
      if (sql.includes('information_schema.TABLES')) assert.deepEqual(values, ['secret', 'records']);
      calls.push(sql);
      return [rows];
    }),
  );
  async function read(name: string, data: unknown[], args = {}) {
    rows = data;
    const response = await client.request('tools/call', { name, arguments: args });
    assert(!response.result?.isError, name + ' ' + toolText(response));
    assert.doesNotMatch(JSON.stringify(response), /secret/u);
    return JSON.parse(toolText(response));
  }
  try {
    const metrics = await read('inspect_database_health', [
      {
        serverVersion: '8.4.3-secret',
        maxConnections: 100,
        connected: '90',
        running: '4',
        uptimeSeconds: '120',
        slowQueries: '2',
        transactions: 1,
        lockWaits: 1,
        bufferPages: 10,
        freeBufferPages: '4',
      },
    ]);
    assert.deepEqual(metrics.alerts, ['REVIEW_CONNECTION_USAGE', 'INSPECT_LOCK_WAITS']);
    assert.equal(metrics.availableConnections, 10);
    assert.equal(metrics.version, '8.4.3');
    assert.deepEqual(
      await read('inspect_table_stats', [{ estimatedRows: null, dataBytes: '200', indexBytes: 0 }], { schema: 'secret', table: 'records' }),
      { estimatedRows: null, dataBytes: 200, indexBytes: 0 },
    );
    assert.deepEqual(await read('inspect_locks', [{ waitingThread: '2', blockingThread: 3, other: 'secret' }]), {
      items: [{ waitingThread: 2, blockingThread: 3 }],
      hasMore: false,
    });
    const activity = await read('inspect_active_queries', Array(51).fill({ threadId: '2', stateSeconds: '15', commandType: 'Query', sql: 'secret' }));
    assert.equal(activity.items.length, 50);
    assert.equal(activity.hasMore, true);
    assert.deepEqual(activity.items[0], { threadId: 2, stateSeconds: 15, command: 'Query' });
    assert.deepEqual(await read('inspect_permissions', [{ grantScope: 'schema', privilegeName: 'SELECT', user: 'secret' }]), {
      items: [{ scope: 'schema', privilege: 'SELECT' }],
      hasMore: false,
    });
    assert.equal(calls.length, 5);
  } finally {
    await client.close();
  }
});

test('diagnostics reject extra arguments, missing targets, unsafe counts and untrusted strings without echoing data', async () => {
  let calls = 0;
  const client = await connect(
    createApplication(async () => {
      calls++;
      if (calls === 1) throw Object.assign(new Error('secret'), { code: 'ER_TABLEACCESS_DENIED_ERROR' });
      return [[{ grantScope: 'global', privilegeName: 'secret', waitingThread: '9007199254740992', blockingThread: 1 }]];
    }),
  );
  try {
    for (const name of ['inspect_table_stats', 'inspect_locks', 'inspect_permissions', 'inspect_database_health', 'inspect_active_queries']) {
      const response = await client.request('tools/call', { name, arguments: { sql: 'select 1' } });
      assert(response.result?.isError || !response.result);
    }
    assert.equal(calls, 0);
    for (const name of ['inspect_active_queries', 'inspect_permissions', 'inspect_locks']) {
      const response = await client.request('tools/call', { name, arguments: {} });
      assert.equal(response.result?.isError, true);
      assert.doesNotMatch(JSON.stringify(response), /secret|9007199254740992/u);
      assert.equal(
        (response.result?.structuredContent as { code: string }).code,
        name === 'inspect_active_queries' ? 'MYSQL_QUERY_AUTHORIZATION_DENIED' : 'MYSQL_DIAGNOSTIC_UNAVAILABLE',
      );
    }
    assert.equal(calls, 3);
  } finally {
    await client.close();
  }
});

test('diagnostics distinguish empty snapshots, unavailable metadata and timeouts', async () => {
  let calls = 0;
  const client = await connect(
    createApplication(async () => {
      calls++;
      if (calls === 4) throw Object.assign(new Error('secret'), { code: 'PROTOCOL_SEQUENCE_TIMEOUT' });
      return [[]];
    }),
  );
  try {
    const call = (name: string, args = {}) => client.request('tools/call', { name, arguments: args });
    assert.deepEqual((await call('inspect_locks')).result?.structuredContent, { items: [], hasMore: false });
    const missing = await call('inspect_table_stats', { schema: 'catalog', table: 'records' });
    assert.equal(missing.result?.isError, true);
    const unavailable = await call('inspect_database_health');
    assert.equal(unavailable.result?.isError, true);
    const timeout = await call('inspect_active_queries');
    assert.equal((timeout.result?.structuredContent as { code: string }).code, 'MYSQL_QUERY_TIMEOUT');
    assert.doesNotMatch(JSON.stringify(timeout), /secret/u);
    assert.equal(calls, 4);
  } finally {
    await client.close();
  }
});

test('lists no schemas when information_schema reports none', async () => {
  const application = createApplication(async () => [[]]);
  const client = await connect(application);

  try {
    const response = await client.request('tools/call', { name: 'list_accessible_schemas', arguments: {} });
    assert.deepEqual(JSON.parse(toolText(response)), { metadata: [], nextCursor: null });
  } finally {
    await client.close();
  }
});

test('returns only mocked accessible schema metadata in deterministic bounded query order', async () => {
  let queryOptions: unknown;
  let values: unknown;
  const application = createApplication(async (options, queryValues) => {
    queryOptions = options;
    values = queryValues;
    return [[{ schemaName: 'app' }, { schemaName: 'reporting' } satisfies MetadataRow]];
  });
  const client = await connect(application);

  try {
    const response = await client.request('tools/call', { name: 'list_accessible_schemas', arguments: {} });
    const described = JSON.parse(toolText(response)) as Record<string, unknown>;
    assert.deepEqual(described, {
      metadata: [{ schemaName: 'app' }, { schemaName: 'reporting' }],
      nextCursor: null,
    });
    assert.match((queryOptions as { sql: string }).sql, /ORDER BY SCHEMA_NAME ASC/);
    assert.equal((queryOptions as { timeout: number }).timeout, 30_000);
    assert.deepEqual(values, [101]);
  } finally {
    await client.close();
  }
});

test('caps schema metadata when a driver returns more rows than the SQL limit', async () => {
  const rows = Array.from({ length: 101 }, (_, index) => ({ schemaName: `schema_${index}` }));
  const application = createApplication(async () => [rows]);
  const client = await connect(application);

  try {
    const response = await client.request('tools/call', { name: 'list_accessible_schemas', arguments: {} });
    const metadata = toolMetadata(response);
    assert.equal(metadata.length, 100);
    assert.deepEqual(metadata[0], { schemaName: 'schema_0' });
    assert.deepEqual(metadata.at(-1), { schemaName: 'schema_99' });
  } finally {
    await client.close();
  }
});

test('filters accessible tables by schema with parameterized and bounded metadata query', async () => {
  let queryOptions: unknown;
  let values: unknown;
  const application = createApplication(async (options, queryValues) => {
    queryOptions = options;
    values = queryValues;
    return [
      [
        { schemaName: 'app', tableName: 'accounts', tableType: 'BASE TABLE' },
        { schemaName: 'app', tableName: 'events', tableType: 'BASE TABLE' },
      ],
    ];
  });
  const client = await connect(application);

  try {
    const response = await client.request('tools/call', {
      name: 'list_accessible_tables',
      arguments: { schema: 'app' },
    });
    const described = JSON.parse(toolText(response)) as Record<string, unknown>;
    assert.deepEqual(described, {
      metadata: [
        { schemaName: 'app', tableName: 'accounts', tableType: 'BASE TABLE' },
        { schemaName: 'app', tableName: 'events', tableType: 'BASE TABLE' },
      ],
      nextCursor: null,
    });
    assert.match((queryOptions as { sql: string }).sql, /WHERE TABLE_SCHEMA = \?/);
    assert.match((queryOptions as { sql: string }).sql, /ORDER BY TABLE_SCHEMA ASC, TABLE_NAME ASC/);
    assert.equal((queryOptions as { timeout: number }).timeout, 30_000);
    assert.deepEqual(values, ['app', 101]);
  } finally {
    await client.close();
  }
});

test('returns an empty table result for an inaccessible requested schema', async () => {
  const application = createApplication(async () => [[]]);
  const client = await connect(application);

  try {
    const response = await client.request('tools/call', {
      name: 'list_accessible_tables',
      arguments: { schema: 'inaccessible' },
    });
    assert.deepEqual(toolMetadata(response), []);
  } finally {
    await client.close();
  }
});

test('returns only metadata visible through information_schema', async () => {
  const application = createApplication(async () => [[{ schemaName: 'app', tableName: 'visible_table', tableType: 'BASE TABLE' }]]);
  const client = await connect(application);

  try {
    const response = await client.request('tools/call', {
      name: 'list_accessible_tables',
      arguments: { schema: 'app' },
    });
    assert.deepEqual(toolMetadata(response), [{ schemaName: 'app', tableName: 'visible_table', tableType: 'BASE TABLE' }]);
    assert.doesNotMatch(toolText(response), /invisible_table/);
  } finally {
    await client.close();
  }
});

test('caps table metadata when a driver returns more rows than the SQL limit', async () => {
  const rows = Array.from({ length: 101 }, (_, index) => ({
    schemaName: 'app',
    tableName: `table_${index}`,
    tableType: 'BASE TABLE',
  }));
  const application = createApplication(async () => [rows]);
  const client = await connect(application);

  try {
    const response = await client.request('tools/call', {
      name: 'list_accessible_tables',
      arguments: { schema: 'app' },
    });
    assert.equal(toolMetadata(response).length, 100);
  } finally {
    await client.close();
  }
});

test('describes a visible table with parameterized bounded column metadata', async () => {
  let queryOptions: unknown;
  let values: unknown;
  const application = createApplication(async (options, queryValues) => {
    queryOptions = options;
    values = queryValues;
    return [
      [
        {
          schemaName: 'app',
          tableName: 'accounts',
          tableType: 'BASE TABLE',
          columnName: 'id',
          dataType: 'bigint',
          isNullable: 'NO',
          columnKey: 'PRI',
        },
        {
          schemaName: 'app',
          tableName: 'accounts',
          tableType: 'BASE TABLE',
          columnName: 'status',
          dataType: 'varchar',
          isNullable: 'YES',
          columnKey: '',
        },
      ] satisfies DescriptionRow[],
    ];
  });
  const client = await connect(application);

  try {
    const response = await client.request('tools/call', {
      name: 'describe_table',
      arguments: { schema: 'app', table: 'accounts' },
    });
    const described = JSON.parse(toolText(response)) as Record<string, unknown>;
    assert.deepEqual(described, {
      table: { schemaName: 'app', tableName: 'accounts', tableType: 'BASE TABLE' },
      columns: [
        {
          columnName: 'id',
          dataType: 'bigint',
          isNullable: false,
          columnKey: 'PRI',
          columnType: 'bigint',
          characterSet: null,
          collation: null,
          isGenerated: false,
          isAutoIncrement: false,
          hasNonNullDefault: false,
        },
        {
          columnName: 'status',
          dataType: 'varchar',
          isNullable: true,
          columnKey: '',
          columnType: 'varchar',
          characterSet: null,
          collation: null,
          isGenerated: false,
          isAutoIncrement: false,
          hasNonNullDefault: false,
        },
      ],
    });
    assert.match((queryOptions as { sql: string }).sql, /FROM information_schema\.TABLES AS tables/);
    assert.match((queryOptions as { sql: string }).sql, /INNER JOIN information_schema\.COLUMNS AS columns/);
    assert.match((queryOptions as { sql: string }).sql, /WHERE tables\.TABLE_SCHEMA = \?/);
    assert.match((queryOptions as { sql: string }).sql, /AND tables\.TABLE_NAME = \?/);
    assert.match((queryOptions as { sql: string }).sql, /ORDER BY columns\.ORDINAL_POSITION ASC/);
    assert.equal((queryOptions as { timeout: number }).timeout, 30_000);
    assert.deepEqual(values, ['app', 'accounts', 101]);
  } finally {
    await client.close();
  }
});

test('reports only non-null default presence without returning a default value', async () => {
  let queryOptions: unknown;
  const application = createApplication(async (options) => {
    queryOptions = options;
    return [
      [
        {
          schemaName: 'app',
          tableName: 'nullable_defaults',
          tableType: 'BASE TABLE',
          columnName: 'optional_label',
          dataType: 'varchar',
          isNullable: 'YES',
          columnKey: '',
        } satisfies DescriptionRow,
      ],
    ];
  });
  const client = await connect(application);

  try {
    const response = await client.request('tools/call', {
      name: 'describe_table',
      arguments: { schema: 'app', table: 'nullable_defaults' },
    });
    const description = JSON.parse(toolText(response));
    assert.match((queryOptions as { sql: string }).sql, /COLUMN_DEFAULT/);
    assert.equal(description.columns[0].hasNonNullDefault, false);
  } finally {
    await client.close();
  }
});

test('binds quoted-compatible MySQL identifiers without altering their values', async () => {
  let values: unknown;
  const application = createApplication(async (_options, queryValues) => {
    values = queryValues;
    return [
      [
        {
          schemaName: 'sales-2026',
          tableName: 'ações 2024',
          tableType: 'BASE TABLE',
          columnName: 'ação',
          dataType: 'varchar',
          isNullable: 'NO',
          columnKey: '',
        } satisfies DescriptionRow,
      ],
    ];
  });
  const client = await connect(application);

  try {
    const response = await client.request('tools/call', {
      name: 'describe_table',
      arguments: { schema: 'sales-2026', table: 'ações 2024' },
    });
    assert.equal(response.result?.isError, undefined);
    assert.deepEqual(values, ['sales-2026', 'ações 2024', 101]);
  } finally {
    await client.close();
  }
});

test('represents a visible view in its table metadata', async () => {
  const application = createApplication(async () => [
    [
      {
        schemaName: 'reporting',
        tableName: 'active_accounts',
        tableType: 'VIEW',
        columnName: 'id',
        dataType: 'bigint',
        isNullable: 'NO',
        columnKey: '',
      } satisfies DescriptionRow,
    ],
  ]);
  const client = await connect(application);

  try {
    const response = await client.request('tools/call', {
      name: 'describe_table',
      arguments: { schema: 'reporting', table: 'active_accounts' },
    });
    const description = JSON.parse(toolText(response));
    assert.equal(description.table.tableType, 'VIEW');
    assert.equal(description.columns[0].columnName, 'id');
  } finally {
    await client.close();
  }
});

test('returns a safe actionable error for a missing or inaccessible table or view', async () => {
  const application = createApplication(async () => [[]]);
  const client = await connect(application);

  try {
    const response = await client.request('tools/call', {
      name: 'describe_table',
      arguments: { schema: 'app', table: 'missing_table' },
    });
    assert.equal(response.result?.isError, true);
    assert.match(toolText(response), /not found or is not accessible/);
    assert.doesNotMatch(toolText(response), /information_schema|mysql|query/i);
  } finally {
    await client.close();
  }
});

test('caps described column metadata when a driver returns more rows than the SQL limit', async () => {
  const rows = Array.from(
    { length: 101 },
    (_, index) =>
      ({
        schemaName: 'app',
        tableName: 'wide_table',
        tableType: 'BASE TABLE',
        columnName: `column_${index}`,
        dataType: 'varchar',
        isNullable: 'YES',
        columnKey: '',
      }) satisfies DescriptionRow,
  );
  const application = createApplication(async () => [rows]);
  const client = await connect(application);

  try {
    const response = await client.request('tools/call', {
      name: 'describe_table',
      arguments: { schema: 'app', table: 'wide_table' },
    });
    const description = JSON.parse(toolText(response));
    assert.equal(description.columns.length, 100);
    assert.equal(description.columns[0].columnName, 'column_0');
    assert.equal(description.columns.at(-1).columnName, 'column_99');
  } finally {
    await client.close();
  }
});

test('inspects bounded secondary indexes and inbound or outbound foreign-key relationships', async () => {
  const calls: Array<Readonly<{ sql: string; values: unknown }>> = [];
  const application = createApplication(async (options, values) => {
    const sql = (options as { sql: string }).sql;
    calls.push({ sql, values });
    if (sql.includes('FROM information_schema.TABLES')) {
      return [[{ schemaName: 'app', tableName: 'orders', tableType: 'BASE TABLE' }]];
    }
    if (sql.includes('FROM information_schema.STATISTICS')) {
      return [
        [
          {
            indexName: 'idx_orders_created',
            nonUnique: 1,
            sequenceInIndex: 1,
            columnName: 'created_at',
            subPart: null,
            collation: 'A',
            indexType: 'BTREE',
            isVisible: 'YES',
          },
          {
            indexName: 'idx_orders_account_region',
            nonUnique: 0,
            sequenceInIndex: 1,
            columnName: 'account_id',
            subPart: null,
            collation: 'A',
            indexType: 'BTREE',
            isVisible: 'YES',
          },
          {
            indexName: 'idx_orders_account_region',
            nonUnique: 0,
            sequenceInIndex: 2,
            columnName: 'region',
            subPart: 8,
            collation: 'D',
            indexType: 'BTREE',
            isVisible: 'YES',
          },
        ],
      ];
    }
    if (sql.includes('FROM information_schema.KEY_COLUMN_USAGE')) {
      return [
        [
          {
            constraintName: 'fk_orders_account',
            sourceSchemaName: 'app',
            sourceTableName: 'orders',
            sourceColumnName: 'account_id',
            targetSchemaName: 'app',
            targetTableName: 'accounts',
            targetColumnName: 'id',
            ordinalPosition: 1,
            updateRule: 'NO ACTION',
            deleteRule: 'CASCADE',
          },
          {
            constraintName: 'fk_order_items_order',
            sourceSchemaName: 'app',
            sourceTableName: 'order_items',
            sourceColumnName: 'order_id',
            targetSchemaName: 'app',
            targetTableName: 'orders',
            targetColumnName: 'id',
            ordinalPosition: 1,
            updateRule: 'RESTRICT',
            deleteRule: 'RESTRICT',
          },
        ],
      ];
    }
    throw new Error('unexpected metadata query');
  });
  const client = await connect(application);

  try {
    const response = await client.request('tools/call', {
      name: 'inspect_table_relations',
      arguments: { schema: 'app', table: 'orders' },
    });
    assert.equal(response.result?.isError, undefined);
    assert.deepEqual(JSON.parse(toolText(response)), {
      table: { schemaName: 'app', tableName: 'orders', tableType: 'BASE TABLE' },
      secondaryIndexes: [
        {
          name: 'idx_orders_created',
          unique: false,
          type: 'BTREE',
          visible: true,
          columns: [{ columnName: 'created_at', isExpression: false, prefixLength: null, sortDirection: 'ASC' }],
        },
        {
          name: 'idx_orders_account_region',
          unique: true,
          type: 'BTREE',
          visible: true,
          columns: [
            { columnName: 'account_id', isExpression: false, prefixLength: null, sortDirection: 'ASC' },
            { columnName: 'region', isExpression: false, prefixLength: 8, sortDirection: 'DESC' },
          ],
        },
      ],
      foreignKeys: [
        {
          name: 'fk_orders_account',
          direction: 'outbound',
          source: { schemaName: 'app', tableName: 'orders' },
          target: { schemaName: 'app', tableName: 'accounts' },
          columns: [{ sourceColumnName: 'account_id', targetColumnName: 'id' }],
          onDelete: 'CASCADE',
          onUpdate: 'NO ACTION',
        },
        {
          name: 'fk_order_items_order',
          direction: 'inbound',
          source: { schemaName: 'app', tableName: 'order_items' },
          target: { schemaName: 'app', tableName: 'orders' },
          columns: [{ sourceColumnName: 'order_id', targetColumnName: 'id' }],
          onDelete: 'RESTRICT',
          onUpdate: 'RESTRICT',
        },
      ],
    });
    assert.equal(calls.length, 3);
    assert.match(calls[0].sql, /WHERE TABLE_SCHEMA = \? AND TABLE_NAME = \?/);
    assert.deepEqual(calls[0].values, ['app', 'orders']);
    const indexCall = calls.find((call) => call.sql.includes('FROM information_schema.STATISTICS'));
    assert(indexCall !== undefined);
    assert.match(indexCall.sql, /INDEX_NAME <> 'PRIMARY'/);
    assert.deepEqual(indexCall.values, ['app', 'orders', 101]);
    const foreignKeyCall = calls.find((call) => call.sql.includes('FROM information_schema.KEY_COLUMN_USAGE'));
    assert(foreignKeyCall !== undefined);
    assert.match(foreignKeyCall.sql, /REFERENTIAL_CONSTRAINTS/);
    assert.deepEqual(foreignKeyCall.values, ['app', 'orders', 'app', 'orders', 101]);
  } finally {
    await client.close();
  }
});

test('represents functional indexes without exposing their expressions', async () => {
  const application = createApplication(async (options) => {
    const sql = (options as { sql: string }).sql;
    if (sql.includes('FROM information_schema.TABLES')) return [[{ schemaName: 'app', tableName: 'orders', tableType: 'BASE TABLE' }]];
    if (sql.includes('FROM information_schema.STATISTICS')) {
      return [
        [
          {
            indexName: 'idx_functional',
            nonUnique: 1,
            sequenceInIndex: 1,
            columnName: null,
            subPart: null,
            collation: null,
            indexType: 'BTREE',
            isVisible: 'NO',
          },
        ],
      ];
    }
    return [[]];
  });
  const client = await connect(application);

  try {
    const response = await client.request('tools/call', {
      name: 'inspect_table_relations',
      arguments: { schema: 'app', table: 'orders' },
    });
    const inspected = JSON.parse(toolText(response));
    assert.deepEqual(inspected.secondaryIndexes[0].columns, [{ columnName: null, isExpression: true, prefixLength: null, sortDirection: null }]);
    assert.equal('expression' in inspected.secondaryIndexes[0].columns[0], false);
  } finally {
    await client.close();
  }
});

test('rejects invalid relationship inspection requests before querying the pool', async () => {
  let calls = 0;
  const application = createApplication(async () => {
    calls += 1;
    return [[]];
  });
  const client = await connect(application);

  try {
    for (const arguments_ of [
      {},
      { schema: 'app' },
      { schema: '', table: 'orders' },
      { schema: 'app\narchive', table: 'orders' },
      { schema: 'app', table: 'orders\u0000archive' },
      { schema: 'app', table: 123 },
      { schema: 'app', table: 'orders', extra: true },
    ]) {
      const response = await client.request('tools/call', { name: 'inspect_table_relations', arguments: arguments_ });
      assert.equal(response.result?.isError, true);
      assert.match(toolText(response), /Invalid arguments/);
    }
    assert.equal(calls, 0);
  } finally {
    await client.close();
  }
});

test('bounds and sanitizes relational metadata failures', async () => {
  const application = createApplication(async (options) => {
    const sql = (options as { sql: string }).sql;
    if (sql.includes('FROM information_schema.TABLES')) return [[{ schemaName: 'app', tableName: 'orders', tableType: 'BASE TABLE' }]];
    if (sql.includes('FROM information_schema.STATISTICS')) {
      return [
        Array.from({ length: 101 }, (_, index) => ({
          indexName: `idx_${index}`,
          nonUnique: 1,
          sequenceInIndex: 1,
          columnName: 'id',
          subPart: null,
          collation: 'A',
          indexType: 'BTREE',
          isVisible: 'YES',
        })),
      ];
    }
    throw new Error('mysql://user:secret@host/relationship query detail');
  });
  const client = await connect(application);

  try {
    const response = await client.request('tools/call', {
      name: 'inspect_table_relations',
      arguments: { schema: 'app', table: 'orders' },
    });
    assert.equal(response.result?.isError, true);
    assert.match(toolText(response), /Unable to inspect the requested table relationships/);
    assert.doesNotMatch(toolText(response), /secret|query detail/i);
  } finally {
    await client.close();
  }
});

test('advertises discovery tools as read-only with output schemas', async () => {
  const application = createApplication(async () => [[]]);
  const client = await connect(application);

  try {
    const listed = await client.request('tools/list', {});
    const tools = listed.result?.tools as ReadonlyArray<{
      readonly name: string;
      readonly annotations?: { readonly readOnlyHint?: boolean };
      readonly outputSchema?: Record<string, unknown>;
    }>;
    const contractedTools = tools.map(({ name, annotations, outputSchema }) => {
      let schema = JSON.parse(JSON.stringify(outputSchema)) as Record<string, unknown>;
      if (name === 'list_accessible_schemas' || name === 'list_accessible_tables') {
        const required = schema.required as string[];
        const properties = schema.properties as Record<string, unknown>;
        assert(required.includes('nextCursor'));
        assert.deepEqual(properties.nextCursor, { anyOf: [{ type: 'string', pattern: '^[0-9a-f]{64}$' }, { type: 'null' }] });
        schema.required = required.filter((field) => field !== 'nextCursor');
        delete properties.nextCursor;
      }
      if (name === 'describe_table') {
        const properties = schema.properties as Record<string, unknown>;
        const columns = properties.columns as { items: { required: string[]; properties: Record<string, unknown> } };
        for (const field of ['columnType', 'characterSet', 'collation', 'isGenerated', 'isAutoIncrement', 'hasNonNullDefault']) {
          assert(columns.items.required.includes(field));
          delete columns.items.properties[field];
          columns.items.required = columns.items.required.filter((required) => required !== field);
        }
      }
      if (name === 'execute_read_only_query' || name === 'explain_read_only_query') {
        const alternatives = schema.oneOf as ReadonlyArray<Record<string, unknown>>;
        assert.equal(alternatives.length, 2);
        assert.deepEqual(alternatives[1], {
          type: 'object',
          additionalProperties: false,
          required: ['code', 'message'],
          properties: {
            code: {
              enum: [
                'MYSQL_QUERY_POLICY_REJECTED',
                'MYSQL_QUERY_LIMIT_REQUIRED',
                'MYSQL_QUERY_LIMIT_INVALID',
                'MYSQL_QUERY_RESPONSE_TOO_LARGE',
                'MYSQL_QUERY_TIMEOUT',
                'MYSQL_QUERY_AUTHORIZATION_DENIED',
                'MYSQL_QUERY_CONNECTION_FAILED',
                'MYSQL_QUERY_EXECUTION_FAILED',
              ],
            },
            message: { type: 'string' },
          },
        });
        schema = alternatives[0];
      }
      return { name, readOnlyHint: annotations?.readOnlyHint, outputSchema: schema };
    });
    const discoveryToolNames = new Set([
      'list_accessible_schemas',
      'list_accessible_tables',
      'describe_table',
      'execute_read_only_query',
      'explain_read_only_query',
    ]);
    const discoveryTools = contractedTools.filter(({ name }) => discoveryToolNames.has(name));
    assert.deepEqual(discoveryTools, [
      {
        name: 'list_accessible_schemas',
        readOnlyHint: true,
        outputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['metadata'],
          properties: {
            metadata: {
              type: 'array',
              maxItems: 100,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['schemaName'],
                properties: { schemaName: { type: 'string' } },
              },
            },
          },
        },
      },
      {
        name: 'list_accessible_tables',
        readOnlyHint: true,
        outputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['metadata'],
          properties: {
            metadata: {
              type: 'array',
              maxItems: 100,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['schemaName', 'tableName', 'tableType'],
                properties: {
                  schemaName: { type: 'string' },
                  tableName: { type: 'string' },
                  tableType: { type: 'string' },
                },
              },
            },
          },
        },
      },
      {
        name: 'describe_table',
        readOnlyHint: true,
        outputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['table', 'columns'],
          properties: {
            table: {
              type: 'object',
              additionalProperties: false,
              required: ['schemaName', 'tableName', 'tableType'],
              properties: {
                schemaName: { type: 'string' },
                tableName: { type: 'string' },
                tableType: { type: 'string' },
              },
            },
            columns: {
              type: 'array',
              maxItems: 100,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['columnName', 'dataType', 'isNullable', 'columnKey'],
                properties: {
                  columnName: { type: 'string' },
                  dataType: { type: 'string' },
                  isNullable: { type: 'boolean' },
                  columnKey: { type: 'string' },
                },
              },
            },
          },
        },
      },
      {
        name: 'execute_read_only_query',
        readOnlyHint: true,
        outputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['columns', 'rows'],
          properties: {
            columns: {
              type: 'array',
              maxItems: 100,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['name', 'type'],
                properties: {
                  name: { type: 'string' },
                  type: { anyOf: [{ type: 'string' }, { type: 'null' }] },
                },
              },
            },
            rows: {
              type: 'array',
              maxItems: 100,
              items: {
                type: 'object',
                additionalProperties: {
                  anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }, { type: 'null' }],
                },
              },
            },
          },
        },
      },
      {
        name: 'explain_read_only_query',
        readOnlyHint: true,
        outputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['columns', 'rows'],
          properties: {
            columns: {
              type: 'array',
              maxItems: 100,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['name', 'type'],
                properties: {
                  name: { type: 'string' },
                  type: { anyOf: [{ type: 'string' }, { type: 'null' }] },
                },
              },
            },
            rows: {
              type: 'array',
              maxItems: 100,
              items: {
                type: 'object',
                additionalProperties: {
                  anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }, { type: 'null' }],
                },
              },
            },
          },
        },
      },
    ]);
  } finally {
    await client.close();
  }
});

test('rejects invalid table filters without calling the pool', async () => {
  let calls = 0;
  const application = createApplication(async () => {
    calls += 1;
    return [[]];
  });
  const client = await connect(application);

  try {
    for (const arguments_ of [{}, { schema: '' }, { schema: 123 }, { schema: 'app', extra: true }]) {
      const response = await client.request('tools/call', { name: 'list_accessible_tables', arguments: arguments_ });
      assert.equal(response.result?.isError, true);
      assert.match(toolText(response), /Invalid arguments/);
    }
    assert.equal(calls, 0);
  } finally {
    await client.close();
  }
});

test('rejects invalid table descriptions before querying the pool', async () => {
  let calls = 0;
  const application = createApplication(async () => {
    calls += 1;
    return [[]];
  });
  const client = await connect(application);

  try {
    for (const arguments_ of [
      {},
      { schema: 'app' },
      { schema: 'app', table: '' },
      { schema: 'app\nname', table: 'accounts' },
      { schema: 'app', table: 'accounts\u0000archive' },
      { schema: 'app', table: 123 },
      { schema: 'app', table: 'accounts', extra: true },
    ]) {
      const response = await client.request('tools/call', { name: 'describe_table', arguments: arguments_ });
      assert.equal(response.result?.isError, true);
      assert.match(toolText(response), /Invalid arguments/);
    }
    assert.equal(calls, 0);
  } finally {
    await client.close();
  }
});

test('sanitizes metadata query failures', async () => {
  const application = createApplication(async () => {
    throw new Error('mysql://user:secret@host/internal query detail');
  });
  const client = await connect(application);

  try {
    const response = await client.request('tools/call', { name: 'list_accessible_schemas', arguments: {} });
    assert.equal(response.result?.isError, true);
    assert.match(toolText(response), /Unable to list accessible schemas/);
    assert.doesNotMatch(toolText(response), /secret|query detail/);
  } finally {
    await client.close();
  }
});

test('sanitizes table description query failures', async () => {
  const application = createApplication(async () => {
    throw new Error('mysql://user:secret@host/internal query detail');
  });
  const client = await connect(application);

  try {
    const response = await client.request('tools/call', {
      name: 'describe_table',
      arguments: { schema: 'app', table: 'accounts' },
    });
    assert.equal(response.result?.isError, true);
    assert.match(toolText(response), /Unable to describe the requested table or view/);
    assert.doesNotMatch(toolText(response), /secret|query detail/);
  } finally {
    await client.close();
  }
});
