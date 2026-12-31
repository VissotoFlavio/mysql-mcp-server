# MySQL MCP Server

MySQL MCP server with read-only discovery, structured tools and interactive execution of one arbitrary SQL statement at a time.

![MySQL MCP Server](assets/illustration.png)

## Runtime behavior

Use `execute_sql` with `{ sql }` to run one statement, including an unfiltered UPDATE or DELETE. The configured MySQL account determines access. **Any operation the account can perform may be requested**, including irreversible changes and privilege management.

Each structured mutation and each `execute_sql` call asks for approval by default. In an identified context window, you may remember approval for inserts alone, one operation group or all SQL and writes. Use `get_approval_status` to review consent and `revoke_approval` to clear it. See [interactive approval](docs/configuration.md#interactive-approval) for scope and client requirements. Never put credentials in SQL.

- `upsert_rows` accepts insert rows and an explicit list of `updateColumns`. Supply the full non-null primary key in every row. It must be the only unique index. Key updates, generated columns and auto-increment assignments are rejected. MySQL can count a changed duplicate as two affected rows.
- `preview_update_rows` and `preview_delete_rows` check one extra match. When `hasMoreMatches` is true, `matchedRows` is capped at the requested limit and `countIsExact` is false. Concurrent changes can affect a later write.
- `inspect_check_constraints` lists up to 100 names and enforcement flags. Use `alter_table_add_check_constraint` with a named constraint and a predicate such as `{"column":"quantity","operator":"gte","value":0}`. Supported bounds are `gte` and `lte` on ordinary integer columns. Adding an enforced rule can scan the table. `alter_table_drop_check_constraint` removes a named rule. Both require a schema, table, constraint name and reason, and require complete metadata within the 100-rule limit.

Structured tools accept these inputs:

- `update_rows`: `{ schema, table, values, filters, limit, reason }`
- `delete_rows`: `{ schema, table, filters, limit, reason }`
- `drop_table` / `truncate_table`: `{ schema, table, reason }`
- `drop_view`: `{ schema, view, reason }`
- `alter_table_drop_column`: `{ schema, table, column, reason }`
- `drop_schema`: `{ schema, reason }`
- `create_migration_principal`: `{ user, host, credentialReference }`
- `grant_migration_privileges`: `{ user, host, privileges, target }`
- `revoke_migration_privileges`: `{ user, host, privileges, target }`
- `inspect_binary_log_trust`: `{}`
- `set_binary_log_trust`: `{ expectedEnabled, enabled }`
- `create_append_only_trigger`: `{ trigger, timing, event, source, destination, mappings }`

Preview tools remain read-only helpers, but do not issue execution tokens and are not required before update or delete.

Read-only discovery is bounded: schema and table listings use short-lived opaque cursors, `describe_table` returns structural column planning fields without default values, and `inspect_table_relations` returns secondary indexes plus inbound and outbound foreign-key relationships. It never returns index expressions, object definitions, or table rows.

## Advanced discovery

Use `search_database_objects` to locate an object or column by part of its name. Explore nearby tables with `get_schema_graph` and check direct references with `inspect_dependencies`. Use `list_views`, `list_triggers`, `list_routines` and `list_events` for structural inventories. See [arguments, visibility and pagination](docs/configuration.md#advanced-discovery).

## Read-only diagnostics

Use `inspect_database_health` for a server snapshot, then correlate `inspect_locks` and `inspect_active_queries` by thread ID. Use `inspect_table_stats` for one table and `inspect_permissions` for selected direct grants. See [scope and visibility](docs/configuration.md#read-only-diagnostics).

## Performance and optimization

Start with `inspect_expensive_queries` to find statement fingerprints with the most cumulative latency. For a known bounded SELECT, use `analyze_query_performance` to review scan and sort estimates. Use `analyze_table_indexes` to compare existing keys and `recommend_table_indexes` to check an ordered lookup. All four tools are read-only. See [inputs, thresholds and limitations](docs/configuration.md#performance-and-optimization).

## Setup

Run `mysql-mcp-server init-config` from an interactive terminal to create the per-user local profile at `~/.mysql-mcp-server/profiles.json` (the equivalent location below the Windows user profile on Windows). The wizard stores either a password environment-variable reference or, after a hidden prompt and confirmation, a locally protected password. It never connects to MySQL or changes database users, grants, schema, or data.

Use `mysql-mcp-server --profile <name>` in the MCP client launch configuration; `defaultProfile` is used when no profile is named. Existing automation may instead supply the complete direct `MYSQL_HOST`, `MYSQL_DATABASE`, `MYSQL_USER`, and `MYSQL_PASSWORD` environment set. Do not combine the two forms, commit credentials, connection strings, or real database identifiers.

See [configuration](docs/configuration.md), [Codex setup](docs/clients/codex.md), and the [sanitized workflow](docs/sanitized-workflow-demo.md).

## Operating a mutation

1. Discover and inspect the exact target with the read-only tools.
2. Submit the SQL or structured request and review the approval scope when prompted.
3. Verify the resulting state with read-only discovery.
4. For `MYSQL_*_OUTCOME_UNKNOWN`, verify state before any new request. Do not retry automatically.

Destructive operations are irreversible. Use an authorized account, backups, an appropriate maintenance window, and the database's normal change controls.

## Development

```text
npm run check
npm test
```

Integration tests require separate explicit environment guards and a disposable authorized target. Those test guards are not runtime capability settings.

### Local E2E runtime

With Docker running, `npm run test:e2e:runtime` builds the MCP, starts a disposable MySQL 8.4 service with verified TLS required, and exercises the built server through real MCP stdio processes. It generates temporary reader, writer/DDL, and migration-administration profiles, secrets, and TLS material. The suite covers connection and discovery, bounded queries and EXPLAIN, DML previews and writes, structural and destructive DDL, account creation, privilege grants, TLS bootstrap through the CLI, and all six trigger timing/event combinations. It verifies post-operation state and sanitized audit and error contracts, then removes the test profiles, processes, users, schemas, certificates, container, network, and volumes. It never reads local MCP profiles or external database configuration.

See the [release E2E guide](docs/release-e2e.md) for the CI and candidate workflow and a map of MCP tools to scenarios.
