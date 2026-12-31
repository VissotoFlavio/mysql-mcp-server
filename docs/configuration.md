# Configuration

The server starts from one selected MySQL connection profile. By default it reads the per-user local file `~/.mysql-mcp-server/profiles.json`; on Windows, this resolves beneath `%USERPROFILE%`. This keeps each installation independent while using the same home-relative convention on Windows, macOS, and Linux. Write capabilities are always advertised as bounded, structured MCP tools; MySQL privileges are the authorization boundary.

## Local profile setup

Run `mysql-mcp-server init-config` in an interactive terminal before registering the MCP server. The wizard asks for one profile and requires confirmation before it writes the standard local file. It is deliberately unavailable while the server is running over MCP stdio, never overwrites an existing file, does not test connectivity, and does not create or change MySQL users, grants, schemas, or data.

Use `--profile <name>` to select a configured profile; otherwise `defaultProfile` is used. Profile names are limited to letters, digits, `_`, and `-`. The strict JSON schema supports only known connection settings—there are no URLs, DSNs, arbitrary driver options, arbitrary environment interpolation, or dynamic connection routing.

```json
{
  "version": 1,
  "defaultProfile": "readonly",
  "profiles": {
    "readonly": {
      "host": "mysql.example.test",
      "port": 3306,
      "database": "example_catalog",
      "user": "mcp_reader",
      "passwordEnv": "MYSQL_MCP_READER_PASSWORD",
      "tls": {
        "enabled": true,
        "caFile": "/local/path/to/ca.pem"
      }
    }
  }
}
```

Each profile requires `host`, `database`, `user`, and exactly one password source:

- `passwordEnv` is the recommended name of an externally supplied environment variable. The variable's value is read only at process start and is never written to output.
- `password` is an optional local secret written by the wizard only after a hidden prompt and confirmation. Keep the standard file local and private; on POSIX the server rejects a profile file readable by group or other users.

Optional numeric fields are `port`, `poolLimit`, `queueLimit`, `connectTimeoutMs`, `queryTimeoutMs`, and `idleTimeoutMs`; they use the same bounds and defaults as the direct environment variables below. Optional `tls` fields are `enabled`, `caFile`, `certFile`, and `keyFile`. Certificate files require `enabled: true`; a client certificate and private key must be supplied together. TLS always verifies both the trusted certificate chain and the server hostname identity.

### Verified TLS for migration administration

The `init-config` wizard offers an optional verified TLS path. It records only local file references; it never reads certificate files, connects to MySQL, or creates database users, grants, schemas, or data. Choose TLS for a remote migration-administration profile, then provide:

- a CA file when the server uses a private CA; leave it blank only when the issuing CA is already trusted by the operating system;
- a client certificate and matching private key only when the MySQL server requires mutual TLS;
- a `host` value that matches a DNS or IP Subject Alternative Name in the server certificate.

Keep profile, CA, certificate, and private-key files local and readable only by the intended operating-system account. On POSIX, the MCP rejects a profile file accessible by group or other users. Use similarly restrictive permissions and ACLs for all TLS material on every platform.

The MCP does not support disabling certificate or hostname validation, accepting arbitrary TLS options, or insecure public-key retrieval as a workaround for password authentication. Resolve a failed secure bootstrap with the database operator instead.

For a centrally managed local file, set `MYSQL_MCP_CONFIG_FILE` to an absolute local path. The server requires a regular, non-symlink file and applies the same POSIX privacy check. `init-config` and `remove-config` intentionally never write or delete this override.

Run `mysql-mcp-server verify-config [--profile <name>]` explicitly from a terminal to test only connectivity. It opens and closes a MySQL connection without reading rows or changing MySQL state. Use `mysql-mcp-server remove-config` to request removal of only the standard profile file; it asks for confirmation, or accepts `--yes` for an explicitly scripted local removal. Package uninstallation does not automatically remove any configuration file.

## Direct environment for automation

Existing automation can continue to provide direct environment configuration. If any direct MySQL connection variable is present, all of `MYSQL_HOST`, `MYSQL_DATABASE`, `MYSQL_USER`, and `MYSQL_PASSWORD` must be present and the local profile is not read. The server rejects partial direct configuration rather than mixing it with profile fields.

| Variable                        | Required | Default | Purpose                                            |
| ------------------------------- | -------- | ------- | -------------------------------------------------- |
| `MYSQL_HOST`                    | Yes      | —       | MySQL hostname or IPv4 address.                    |
| `MYSQL_PORT`                    | No       | `3306`  | MySQL port.                                        |
| `MYSQL_DATABASE`                | Yes      | —       | Connection context database.                       |
| `MYSQL_USER`                    | Yes      | —       | MySQL account name.                                |
| `MYSQL_PASSWORD`                | Yes      | —       | MySQL password. Keep it outside version control.   |
| `MYSQL_POOL_LIMIT`              | No       | `2`     | Maximum pooled connections.                        |
| `MYSQL_QUEUE_LIMIT`             | No       | `10`    | Maximum queued connection requests.                |
| `MYSQL_CONNECT_TIMEOUT_MS`      | No       | `5000`  | Connection timeout.                                |
| `MYSQL_QUERY_TIMEOUT_MS`        | No       | `30000` | Query timeout.                                     |
| `MYSQL_IDLE_TIMEOUT_MS`         | No       | `60000` | Pool idle timeout.                                 |
| `MYSQL_TLS`                     | No       | `false` | Enables TLS.                                       |
| `MYSQL_TLS_REJECT_UNAUTHORIZED` | No       | `true`  | Must remain `true` when provided.                  |
| `MYSQL_TLS_CA_FILE`             | No       | —       | Local CA file path when TLS is enabled.            |
| `MYSQL_TLS_CERT_FILE`           | No       | —       | Local client certificate path when TLS is enabled. |
| `MYSQL_TLS_KEY_FILE`            | No       | —       | Local client key path when TLS is enabled.         |

There are no `MYSQL_DML_ENABLED`, `MYSQL_DDL_ENABLED`, destructive-operation flags, schema allowlists, or metadata-completeness attestations. Legacy variables are ignored for compatibility and should be removed from launch configuration.

## Interactive approval

Use a trusted client that supports MCP form elicitation and presents each request to the user. The server relies on the client to collect the human decision. Automatic form acceptance gives the caller all privileges of the configured account. Use a read-only MySQL account to enforce read-only access.

By default each structured write and each `execute_sql` call asks for approval. The form shows the operation and arguments. Each pending form expires after two minutes and its response can only be used once. Declining, cancelling or leaving **Approve this operation** unchecked prevents execution. Dedicated read-only and preview tools do not ask.

In an identified window, optionally select one scope alongside approval. Leave every optional box unchecked to approve once. Scopes accumulate across approvals.

- `insert` covers only `insert_rows` and is offered only there.
- `dml` covers structured inserts, upserts, updates and deletes.
- `ddl` includes destructive operations such as drops and truncation.
- `administration` includes migration accounts, privileges, triggers and binary log trust.
- `sql` covers every `execute_sql` call, including destructive and administrative statements.
- `all` covers all of these groups.

The group option applies to the current tool's group. Call `get_approval_status` with `{}` to see `contextIdentified` and `rememberedScopes`. Call `revoke_approval` with `{}` to clear all remembered scopes and outstanding forms on this server. Revocation neither contacts MySQL nor cancels work already running. Client-side permission dialogs are independent.

The server uses trusted client metadata (`_meta.sessionId`, `_meta.threadId`, `_meta.windowId`) to identify the active context. It keeps consent in memory and clears it on disconnect, initialization or when another approval-checked call changes or loses that identity. The client must change the window ID when replacing the context. Without all three identifiers the form only offers single-use approval. Without form support writes cannot proceed.

### Free-form SQL

Send `{ "sql": "UPDATE demo_items SET archived = 1" }` to `execute_sql`. This example affects **every row**. No filter, LIMIT, preview, reason, local switch or confirmation token is required. MySQL enforces a single statement through the connection protocol with multi-statements disabled. Quoted semicolons are allowed. A single statement can have multiple effects through routines, triggers or cascading constraints.

SQL is limited to 65,536 UTF-16 code units. The client sees its full text, so keep secrets out of it. Local file uploads are disabled. Each call discards its connection, so session changes and open transactions cannot be carried to the next call. The response includes an operation ID, affected rows, optional insert ID, columns and positional rows from the first result set. Output is bounded to 100 rows and a 512 KiB payload budget. Check `truncated` for omitted results. These output limits do not restrict affected rows.

Audit events contain the operation ID, phase and time. SQL and driver errors are omitted. After `MYSQL_SQL_OUTCOME_UNKNOWN`, verify state before considering a new request. There is no automatic retry.

## Advanced discovery

Each tool runs one bounded SELECT against information_schema with the configured timeout. These tools expose structural metadata visible to the configured account. They omit SQL bodies, definitions, definers, comments and stored rows. Results depend on privileges and server support. An empty page cannot establish that an object is absent or safe to remove.

| Tool                      | Input                              | Result                                                                                                                                     |
| ------------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `search_database_objects` | `{ schema, term, kind?, cursor? }` | Case-insensitive name fragment search. Each match includes `objectKind`, `objectName` and the parent `tableName` for columns and triggers. |
| `list_views`              | `{ schema, cursor? }`              | View name, updatability and check option.                                                                                                  |
| `list_triggers`           | `{ schema, cursor? }`              | Trigger name, subject table, timing and event.                                                                                             |
| `list_routines`           | `{ schema, cursor? }`              | Procedure or function name, type, declared SQL data access and determinism.                                                                |
| `list_events`             | `{ schema, cursor? }`              | Scheduled event name, schedule type and status.                                                                                            |
| `inspect_dependencies`    | `{ schema, table, cursor? }`       | Direct relationships for a table or view, including related schema, name and foreign key constraint name when applicable.                  |
| `get_schema_graph`        | `{ schema, rootTable?, depth? }`   | Base table names in `nodes`, directed foreign keys in `edges` and a `truncated` flag.                                                      |

Identifiers and search terms are limited to 64 characters. Use a nonblank term. Percent and underscore are literal characters. Restrict `kind` to TABLE, VIEW, COLUMN, TRIGGER, FUNCTION, PROCEDURE or EVENT, or omit it to search all seven kinds.

Paged tools return up to 50 `metadata` entries. Repeat the same request with the returned `nextCursor` as `cursor` until it is null. Each token is single-use, expires after five minutes and is tied to this server instance, tool and arguments. Pages use offsets. Restart if metadata changes during traversal.

For dependencies, INBOUND means the related object depends on the requested object. OUTBOUND means the requested object refers to the related one. Results cover foreign keys, direct view references from VIEW_TABLE_USAGE and trigger attachments. They can cross schemas. Trigger bodies, routine calls, dynamic SQL and transitive references are outside this check.

The graph includes isolated tables and follows foreign keys in both directions within one schema. Edges point from child to parent and group column pairs in constraint order. With an exact `rootTable`, depth defaults to one hop and can range from zero to five. Without a root, omit depth. A graph contains at most 100 nodes, 100 edges and 256 column pairs. Check `truncated` before interpreting results. The server rejects a missing root, inconsistent metadata or more than 2,048 joined catalog rows before traversal to avoid splitting a composite key.

## Read-only diagnostics

Each tool runs one fixed SELECT with the configured timeout. No approval, SQL input or connection override is needed. Responses omit statement text, lock values, accounts, hosts and connection details. Snapshots are independent and can change between calls.

- `inspect_database_health` takes `{}`. Returns the numeric server version, uptime in seconds, connected and running threads, maximum and estimated available connections, cumulative slow queries, InnoDB transaction and current row lock wait counts, total and free buffer pool pages. Alerts flag connection usage at or above 90% and current lock waits. Requires visibility into Performance Schema global status and PROCESS for INNODB_TRX.
- `inspect_table_stats` takes `{ schema, table }`. Returns estimated rows, data bytes and index bytes for one visible base table. Statistics may be cached. Null indicates unavailable measurements.
- `inspect_locks` takes `{}`. Returns InnoDB data lock wait edges as waiting and blocking Performance Schema thread IDs. IDs may be null. Metadata locks are outside this snapshot.
- `inspect_active_queries` takes `{}`. Lists other foreground Query and Execute threads, longest time in current state first. State duration in seconds can differ from total execution time. A blocker can be idle and absent from this list.
- `inspect_permissions` takes `{}`. Lists selected direct global and configured-schema grants for the authenticated account (SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, DROP, INDEX, REFERENCES, EXECUTE, SHOW VIEW, PROCESS, CREATE VIEW, TRIGGER and EVENT). Roles, wildcard schema patterns, object grants and restrictions are outside this summary. Never use it as an authorization decision.

List responses contain up to 50 `items` and a `hasMore` flag. Visibility depends on server instrumentation and the selected account. Performance Schema reads may require additional privileges. An empty list cannot prove absence of activity. Driver failures use the read-only query codes below. Missing, ambiguous or invalid metadata returns `MYSQL_DIAGNOSTIC_UNAVAILABLE`.

## Performance and optimization

Each tool makes a single read-only request under the configured timeout. No tool executes index changes, resets statistics or returns raw plans, SQL text, samples or bound values.

### Query plans

`analyze_query_performance` accepts the same `{ sql, parameters }` as `explain_read_only_query`, including the literal LIMIT policy below. It uses ordinary EXPLAIN and expects MySQL's traditional tabular format. Unsupported formats and plans above 100 steps fail closed. Use the existing EXPLAIN tool to inspect plan details separately.

Each step has a one-based position, an estimated row count (possibly null) and findings for full table or index scans, no selected key on a table scan, filesort, temporary tables and estimates of at least 10,000 rows. A scan at or above that threshold gives HIGH risk, other findings give MEDIUM, and no findings give LOW. Recommendations are deduplicated across steps. Estimates apply per step and cannot be added to predict total work. A scan of a small table can be preferable to an index lookup.

### Table indexes

`analyze_table_indexes` accepts `{ schema, table }`. It reports primary key presence and returns up to 50 pairs of visible B-tree indexes, with `hasMore` for additional pairs. DUPLICATE requires equal column order, direction, prefix lengths and uniqueness. LEFT_PREFIX requires a shorter non-unique key matching the start of a longer key. Invisible, functional, non-B-tree and unordered indexes are excluded from pair comparisons. Review constraints, foreign keys and measured workload before considering removal.

`recommend_table_indexes` accepts `{ schema, table, columns }` with 1–16 distinct exact column names in lookup order. It compares full-column B-tree left prefixes for equality lookups. A visible match returns COVERED, an invisible match returns REVIEW_INVISIBLE_INDEX, and unsupported types return REVIEW_COLUMN_TYPES. CONSIDER_BTREE returns candidate columns for manual review. Check alternative column orders, selectivity, maximum key bytes, write costs and EXPLAIN before deciding. This check does not predict optimizer choices or ordering for sorted results.

Both tools read metadata visible to the account for one base table. They require MySQL 8 index visibility metadata and reject incomplete or inconsistent catalogs, including more than 2,048 combined column and key-part rows. Missing or inaccessible tables and unknown columns return a sanitized diagnostic.

### Statement cost

`inspect_expensive_queries` accepts `{}`. It requires read access to `performance_schema.events_statements_summary_by_digest`. It ranks up to 20 non-null statement fingerprints in the current default schema by cumulative wait time. The results include execution count, total, mean and maximum wait in whole milliseconds (truncated), rows examined, executions without an index and temporary disk tables. The fingerprint identifies a normalized statement group. This includes writes as well as reads. Counters reflect the available instrumentation window since collection or reset. High totals can reflect frequent short calls. An empty list can also mean instrumentation is unavailable.

## Bounded read-only query contract

`execute_read_only_query` and `explain_read_only_query` accept one policy-approved `SELECT` (including a safe CTE) and driver-bound JSON scalar parameters. Queries that read a table, view, CTE, or other data source require a literal `LIMIT` from `0` through `100`, including `LIMIT offset, count` and `LIMIT count OFFSET offset`. A source-free single-row projection such as `SELECT 1 AS probe` is also accepted without `LIMIT`; it cannot produce more than one row. The server rejects multi-statements, mutation statements, locking reads, unsafe nested statements, non-literal limits, and result sets above the response byte limit.

Read-only failures return only the following stable, sanitized diagnostic codes in `structuredContent`; the server never returns MySQL driver messages, SQL text, credentials, object names, or row data in an error.

| Code                               | Meaning                                                                                                   |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `MYSQL_QUERY_POLICY_REJECTED`      | The statement is not one approved read-only `SELECT`.                                                     |
| `MYSQL_QUERY_LIMIT_REQUIRED`       | A data-source query omitted its required literal `LIMIT`.                                                 |
| `MYSQL_QUERY_LIMIT_INVALID`        | The supplied `LIMIT` is not a literal integer from `0` through `100`.                                     |
| `MYSQL_QUERY_RESPONSE_TOO_LARGE`   | The bounded result exceeded the 512 KiB serialized response ceiling.                                      |
| `MYSQL_QUERY_TIMEOUT`              | The configured read-only query timeout elapsed.                                                           |
| `MYSQL_QUERY_AUTHORIZATION_DENIED` | MySQL denied the configured account access to the query target.                                           |
| `MYSQL_QUERY_CONNECTION_FAILED`    | The connection failed while the query was being executed.                                                 |
| `MYSQL_QUERY_EXECUTION_FAILED`     | MySQL could not execute the otherwise approved query; inspect only authorized local/operator diagnostics. |

## Profile roles

Use separate accounts and profiles for separate operating responsibilities:

- **Read-only**: discovery, description, bounded reads, and query planning only.
- **Runtime/write**: the normal bounded DML and DDL surface, with only the MySQL privileges needed by the application operation.
- **Migration administration**: the dedicated administrative profile that enables principal creation, grants, or triggers. Prefer verified TLS and grant only the narrow MySQL privileges required for that operation.
- **Emergency access**: a temporary break-glass process controlled outside the MCP. Do not store it as the default profile, enable it permanently, or use it to bypass certificate verification.

Run `mysql-mcp-server verify-config --profile <name>` after local setup. It opens and closes one connection without reading rows or mutating MySQL. Its redacted connection diagnostics are:

| Code                                     | Safe action                                                                                                      |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `MYSQL_CONNECTION_TLS_FAILED`            | Check the trusted CA, matching certificate/key pair, and server certificate identity with the database operator. |
| `MYSQL_CONNECTION_AUTHENTICATION_FAILED` | Check the locally supplied credential and the server's authentication requirements without exposing either.      |
| `MYSQL_CONNECTION_NETWORK_FAILED`        | Check routing, firewall, port exposure, and MySQL availability.                                                  |
| `MYSQL_CONNECTION_FAILED`                | Treat the cause as unclassified and inspect only local configuration and operator-approved diagnostics.          |

## Migration-administration capabilities

All administrative tools are registered at startup. Legacy MYSQL_MIGRATION_ADMIN_*_ENABLED switches are ignored. The old `confirmation` string is optional. If supplied, it must match the target and cannot replace the interactive prompt. Principal creation still needs a local credential reference.

`MYSQL_MIGRATION_ADMIN_CREDENTIAL_REFERENCES` never contains a secret value. For example, the following local-only value declares one reference without exposing its password:

```text
MYSQL_MIGRATION_ADMIN_CREDENTIAL_REFERENCES={"migration_executor":{"passwordEnv":"MYSQL_MIGRATION_EXECUTOR_PASSWORD"}}
```

The matching password variable is resolved only by the server's internal executor. It must never be passed through an MCP request or written to tool output, logs, audit records, repository files, issues or pull requests. Unknown, malformed and unavailable references fail without disclosing secret material.

`create_migration_principal` accepts only `{ user, host, credentialReference }`. `host` permits valid MySQL wildcard syntax such as `%` and `_`; the MCP does not impose a business-policy restriction on the host value. It validates the structured account shape and generates canonical SQL internally. MySQL requires a password literal for `CREATE USER`. The server resolves it from the named local reference and escapes it using the SQL mode of the same UTF-8 connection. Password values are never accepted through MCP or written to MCP output or audit records.

`grant_migration_privileges` accepts `{ user, host, privileges, target }`, where `target` is exactly `{ scope: "schema", schema }`, `{ scope: "table", schema, table }`, or `{ scope: "column", schema, table, columns }`. Column targets name one existing table and one or more existing columns; each requested privilege is applied to exactly that set of columns. The MCP accepts structurally valid MySQL privilege names without a business allowlist, including multiword and dynamic privilege names. It does not accept raw `GRANT` SQL, role assignment, global scope, wildcard targets, `GRANT OPTION`, or `WITH` clauses. MySQL determines whether each supplied privilege is valid at the selected scope and whether the configured account may grant it. The interactive approval covers the principal, target and privilege list. A repeated grant is submitted to MySQL rather than converted into an MCP no-op; its normalized execution metadata is returned without raw driver messages.

`revoke_migration_privileges` accepts the same structured request and target forms. It emits a canonical `REVOKE` for only the named privileges and target, so unrelated schema, table, and column grants are not included. MySQL determines whether the requested privilege exists and may be revoked. A repeated revoke is submitted to MySQL and returns its sanitized deterministic outcome rather than becoming an MCP no-op. If a result is `MYSQL_MIGRATION_ADMIN_OUTCOME_UNKNOWN`, verify the exact account grant state before submitting another request; the server never retries it automatically.

`inspect_binary_log_trust` returns only two global booleans: whether binary logging is enabled and whether `log_bin_trust_function_creators` is enabled. `set_binary_log_trust` accepts only `{ expectedEnabled, enabled }`. It reads the current safe boolean before the mutation, fails closed when it does not equal `expectedEnabled`, emits only the canonical `SET GLOBAL log_bin_trust_function_creators = 0` or `= 1` statement, then reads the effective global value again. The interactive approval covers both expected and requested values. It never accepts a variable name, expression, session value, raw SQL, or arbitrary `SET GLOBAL` input. Changing this server-wide setting can affect trigger and stored-function creation for every client. Restore the prior value explicitly after the reviewed migration; this capability is not a substitute for granting broad privileges to the migration principal.

`create_append_only_trigger` accepts `{ trigger, timing, event, source, destination, mappings }`. `timing` is `BEFORE` or `AFTER`; `event` is `INSERT`, `UPDATE`, or `DELETE`. It therefore supports all six native timing/event combinations. `source` and `destination` each identify one schema and table; every mapping declares `destinationColumn`, `sourceRow` and `sourceColumn`. An `INSERT` trigger accepts `NEW`, a `DELETE` trigger accepts `OLD`, and an `UPDATE` trigger accepts either. The caller chooses the source, destination and mappings; the MCP has no fixed table, column or business-rule allowlist. It constructs only the canonical single-row `INSERT` trigger body and accepts no raw SQL, blocks, multiple statements, or body fragments.

The tool preflights exact source/destination tables and columns and the absence of the trigger name immediately before submission. A post-submission unknown outcome must be verified against the exact trigger before submitting another request; the server never retries it automatically.

Audit records contain only hashes and target kind; they never contain passwords, SQL text, trigger bodies, mappings or raw driver messages.

## Authorization

Grant only the MySQL privileges appropriate for the account and target schemas. `create_migration_principal` requires a separately configured administrative connection with `CREATE USER` and read access to the exact account metadata in `mysql.user`. `grant_migration_privileges` and `revoke_migration_privileges` require the MySQL privileges needed to make the requested change, plus read access to the exact account metadata in `mysql.user` and target metadata in `information_schema`. `inspect_binary_log_trust` requires read access to the two global variables; `set_binary_log_trust` additionally requires the MySQL authority to set `log_bin_trust_function_creators` globally. `create_append_only_trigger` requires the MySQL privileges to create the requested trigger and read access to exact table, column and trigger metadata. Do not give that principal broader privileges than operationally required. Structured tools still validate identifiers, input bounds, target shape, and relevant metadata; they do not expose arbitrary SQL or dynamic connection settings.

`DROP`, `TRUNCATE`, and other irreversible operations require per-call or current-window approval. They remain audited, never retry automatically after uncertain outcomes, and should be followed by read-only verification.

## Integration tests

Variables beginning with `MYSQL_*_INTEGRATION_TEST` and matching confirmation variables guard repository integration tests only. They are not runtime capability switches. Set them only for an explicitly authorized, disposable target; never place real credentials or production object names in committed files or public evidence.

The `create_migration_principal` integration test additionally requires all of the following: `MYSQL_MIGRATION_ADMIN_CREATE_PRINCIPAL_INTEGRATION_TEST=true`, `MYSQL_MIGRATION_ADMIN_CREATE_PRINCIPAL_INTEGRATION_CONFIRM=isolated-migration-principal-create-drop`, `MYSQL_MIGRATION_ADMIN_CREATE_PRINCIPAL_ENABLED=true`, a fresh `MYSQL_MIGRATION_ADMIN_INTEGRATION_USER` beginning with `mcp_migration_test_`, `MYSQL_MIGRATION_ADMIN_INTEGRATION_HOST`, and an approved `MYSQL_MIGRATION_ADMIN_INTEGRATION_CREDENTIAL_REFERENCE`. It verifies absence before execution and removes only that exact test principal afterwards.

The `grant_migration_privileges` integration test additionally requires `MYSQL_MIGRATION_ADMIN_GRANT_PRIVILEGES_INTEGRATION_TEST=true`, `MYSQL_MIGRATION_ADMIN_GRANT_PRIVILEGES_INTEGRATION_CONFIRM=isolated-migration-grant-create-revoke-drop`, `MYSQL_MIGRATION_ADMIN_GRANT_PRIVILEGES_ENABLED=true`, `MYSQL_MIGRATION_ADMIN_REVOKE_PRIVILEGES_ENABLED=true`, and fresh `MYSQL_MIGRATION_GRANT_INTEGRATION_SCHEMA` and `MYSQL_MIGRATION_GRANT_INTEGRATION_USER` values beginning with `mcp_migration_test_`, plus `MYSQL_MIGRATION_GRANT_INTEGRATION_HOST`. It creates and removes only those fresh disposable objects.

The `binary-log-trust` integration test additionally requires `MYSQL_MIGRATION_ADMIN_BINARY_LOG_TRUST_INTEGRATION_TEST=true`, `MYSQL_MIGRATION_ADMIN_BINARY_LOG_TRUST_INTEGRATION_CONFIRM=isolated-binary-log-trust-transition-restore`, and `MYSQL_MIGRATION_ADMIN_BINARY_LOG_TRUST_ENABLED=true`. It runs only against an explicitly authorized disposable server, transitions the exact global variable, checks expected-state mismatch, and restores the original value through the MCP.

The `create_append_only_trigger` integration test additionally requires `MYSQL_MIGRATION_ADMIN_CREATE_APPEND_ONLY_TRIGGER_INTEGRATION_TEST=true`, `MYSQL_MIGRATION_ADMIN_CREATE_APPEND_ONLY_TRIGGER_INTEGRATION_CONFIRM=isolated-migration-trigger-create-drop`, `MYSQL_MIGRATION_ADMIN_CREATE_APPEND_ONLY_TRIGGER_ENABLED=true`, and a fresh `MYSQL_MIGRATION_TRIGGER_INTEGRATION_SCHEMA` value beginning with `mcp_migration_test_`. It creates and removes only fresh disposable tables and the exact trigger inside that schema.
