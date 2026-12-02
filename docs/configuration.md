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

The package contains bounded migration-administration capabilities. Each requires its own explicit opt-in. This release registers `create_migration_principal`, `grant_migration_privileges`, `revoke_migration_privileges`, `inspect_binary_log_trust`, `set_binary_log_trust`, and `create_append_only_trigger`.

| Variable                                                   | Default | Purpose                                                                                                                |
| ---------------------------------------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------- |
| `MYSQL_MIGRATION_ADMIN_CREATE_PRINCIPAL_ENABLED`           | `false` | Registers the bounded `create_migration_principal` capability.                                                         |
| `MYSQL_MIGRATION_ADMIN_GRANT_PRIVILEGES_ENABLED`           | `false` | Registers the structured schema/table/column `grant_migration_privileges` capability.                                  |
| `MYSQL_MIGRATION_ADMIN_REVOKE_PRIVILEGES_ENABLED`          | `false` | Registers the structured schema/table/column `revoke_migration_privileges` capability.                                 |
| `MYSQL_MIGRATION_ADMIN_BINARY_LOG_TRUST_ENABLED`           | `false` | Registers the paired bounded `inspect_binary_log_trust` and `set_binary_log_trust` prerequisite capabilities.          |
| `MYSQL_MIGRATION_ADMIN_CREATE_APPEND_ONLY_TRIGGER_ENABLED` | `false` | Registers the declarative `create_append_only_trigger` capability.                                                     |
| `MYSQL_MIGRATION_ADMIN_CREDENTIAL_REFERENCES`              | —       | Strict JSON map of allowed named principal-password environment references. Required if principal creation is enabled. |

`MYSQL_MIGRATION_ADMIN_CREDENTIAL_REFERENCES` never contains a secret value. For example, the following local-only value declares one reference without exposing its password:

```text
MYSQL_MIGRATION_ADMIN_CREDENTIAL_REFERENCES={"migration_executor":{"passwordEnv":"MYSQL_MIGRATION_EXECUTOR_PASSWORD"}}
```

The matching password variable is resolved only by the server's internal executor. It must never be passed through an MCP request or written to tool output, logs, audit records, repository files, issues or pull requests. Unknown, malformed and unavailable references fail without disclosing secret material.

`create_migration_principal` accepts only `{ user, host, credentialReference, confirmation }`. `host` permits valid MySQL wildcard syntax such as `%` and `_`; the MCP does not impose a business-policy restriction on the host value. It validates the structured account shape and generates canonical SQL internally. MySQL requires a password literal for `CREATE USER`. The server resolves it from the named local reference and escapes it using the SQL mode of the same UTF-8 connection. Password values are never accepted through MCP or written to MCP output or audit records.

Its confirmation is deterministic and target-bound. For a placeholder account `migration_executor@%`, the confirmation is `confirm:create_migration_principal:{"kind":"principal","principal":"migration_executor@%"}`. The tool reads the effective principal for redacted audit correlation, preflights the exact account absence immediately before mutation, and returns a conflict if it already exists. A post-submission unknown outcome must be verified against the exact account before submitting another request; the server never retries it automatically.

`grant_migration_privileges` accepts `{ user, host, privileges, target, confirmation }`, where `target` is exactly `{ scope: "schema", schema }`, `{ scope: "table", schema, table }`, or `{ scope: "column", schema, table, columns }`. Column targets name one existing table and one or more existing columns; each requested privilege is applied to exactly that set of columns. The MCP accepts structurally valid MySQL privilege names without a business allowlist, including multiword and dynamic privilege names. It does not accept raw `GRANT` SQL, role assignment, global scope, wildcard targets, `GRANT OPTION`, or `WITH` clauses. MySQL determines whether each supplied privilege is valid at the selected scope and whether the configured account may grant it. The confirmation binds the principal, target and privilege list. A repeated grant is submitted to MySQL rather than converted into an MCP no-op; its normalized execution metadata is returned without raw driver messages.

`revoke_migration_privileges` accepts the same structured request and target forms, but has its own opt-in and confirmation namespace. It emits a canonical `REVOKE` for only the named privileges and target, so unrelated schema, table, and column grants are not included. MySQL determines whether the requested privilege exists and may be revoked. A repeated revoke is submitted to MySQL and returns its sanitized deterministic outcome rather than becoming an MCP no-op. If a result is `MYSQL_MIGRATION_ADMIN_OUTCOME_UNKNOWN`, verify the exact account grant state before submitting another request; the server never retries it automatically.

`inspect_binary_log_trust` returns only two global booleans: whether binary logging is enabled and whether `log_bin_trust_function_creators` is enabled. `set_binary_log_trust` accepts only `{ expectedEnabled, enabled, confirmation }`. It reads the current safe boolean before the mutation, fails closed when it does not equal `expectedEnabled`, emits only the canonical `SET GLOBAL log_bin_trust_function_creators = 0` or `= 1` statement, then reads the effective global value again. Its confirmation binds both expected and requested values. It never accepts a variable name, expression, session value, raw SQL, or arbitrary `SET GLOBAL` input. Changing this server-wide setting can affect trigger and stored-function creation for every client. Restore the prior value explicitly after the reviewed migration; this capability is not a substitute for granting broad privileges to the migration principal.

`create_append_only_trigger` accepts `{ trigger, timing, event, source, destination, mappings, confirmation }`. `timing` is `BEFORE` or `AFTER`; `event` is `INSERT`, `UPDATE`, or `DELETE`. It therefore supports all six native timing/event combinations. `source` and `destination` each identify one schema and table; every mapping declares `destinationColumn`, `sourceRow` and `sourceColumn`. An `INSERT` trigger accepts `NEW`, a `DELETE` trigger accepts `OLD`, and an `UPDATE` trigger accepts either. The caller chooses the source, destination and mappings; the MCP has no fixed table, column or business-rule allowlist. It constructs only the canonical single-row `INSERT` trigger body and accepts no raw SQL, blocks, multiple statements, or body fragments.

Its confirmation binds the full normalized definition, including event, timing, source, destination and ordered mappings. For example, a placeholder one-column definition uses `confirm:create_append_only_trigger:{"kind":"trigger","schema":"source_schema","table":"source_table","trigger":"source_event","timing":"AFTER","event":"INSERT","destinationSchema":"audit_schema","destinationTable":"event_log","mappings":"source_id:NEW:id"}`. The tool preflights exact source/destination tables and columns and the absence of the trigger name immediately before submission. A post-submission unknown outcome must be verified against the exact trigger before submitting another request; the server never retries it automatically.

Audit records contain only hashes and target kind; they never contain passwords, SQL text, trigger bodies, mappings or raw driver messages.

## Authorization

Current MCP tools do not grant, elevate, or switch MySQL permissions except through the explicit migration-administration tools. Grant only the MySQL privileges appropriate for the account and target schemas. `create_migration_principal` requires a separately configured administrative connection with `CREATE USER` and read access to the exact account metadata in `mysql.user`. `grant_migration_privileges` and `revoke_migration_privileges` require the MySQL privileges needed to make the requested change, plus read access to the exact account metadata in `mysql.user` and target metadata in `information_schema`. `inspect_binary_log_trust` requires read access to the two global variables; `set_binary_log_trust` additionally requires the MySQL authority to set `log_bin_trust_function_creators` globally. `create_append_only_trigger` requires the MySQL privileges to create the requested trigger and read access to exact table, column and trigger metadata. Do not give that principal broader privileges than operationally required. Structured tools still validate identifiers, input bounds, target shape, and relevant metadata; they do not expose arbitrary SQL or dynamic connection settings.

`DROP`, `TRUNCATE`, and other irreversible operations execute directly from their structured input. They remain audited, never retry automatically after uncertain outcomes, and should be followed by read-only verification.

## Integration tests

Variables beginning with `MYSQL_*_INTEGRATION_TEST` and matching confirmation variables guard repository integration tests only. They are not runtime capability switches. Set them only for an explicitly authorized, disposable target; never place real credentials or production object names in committed files or public evidence.

The `create_migration_principal` integration test additionally requires all of the following: `MYSQL_MIGRATION_ADMIN_CREATE_PRINCIPAL_INTEGRATION_TEST=true`, `MYSQL_MIGRATION_ADMIN_CREATE_PRINCIPAL_INTEGRATION_CONFIRM=isolated-migration-principal-create-drop`, `MYSQL_MIGRATION_ADMIN_CREATE_PRINCIPAL_ENABLED=true`, a fresh `MYSQL_MIGRATION_ADMIN_INTEGRATION_USER` beginning with `mcp_migration_test_`, `MYSQL_MIGRATION_ADMIN_INTEGRATION_HOST`, and an approved `MYSQL_MIGRATION_ADMIN_INTEGRATION_CREDENTIAL_REFERENCE`. It verifies absence before execution and removes only that exact test principal afterwards.

The `grant_migration_privileges` integration test additionally requires `MYSQL_MIGRATION_ADMIN_GRANT_PRIVILEGES_INTEGRATION_TEST=true`, `MYSQL_MIGRATION_ADMIN_GRANT_PRIVILEGES_INTEGRATION_CONFIRM=isolated-migration-grant-create-revoke-drop`, `MYSQL_MIGRATION_ADMIN_GRANT_PRIVILEGES_ENABLED=true`, `MYSQL_MIGRATION_ADMIN_REVOKE_PRIVILEGES_ENABLED=true`, and fresh `MYSQL_MIGRATION_GRANT_INTEGRATION_SCHEMA` and `MYSQL_MIGRATION_GRANT_INTEGRATION_USER` values beginning with `mcp_migration_test_`, plus `MYSQL_MIGRATION_GRANT_INTEGRATION_HOST`. It creates and removes only those fresh disposable objects.

The `binary-log-trust` integration test additionally requires `MYSQL_MIGRATION_ADMIN_BINARY_LOG_TRUST_INTEGRATION_TEST=true`, `MYSQL_MIGRATION_ADMIN_BINARY_LOG_TRUST_INTEGRATION_CONFIRM=isolated-binary-log-trust-transition-restore`, and `MYSQL_MIGRATION_ADMIN_BINARY_LOG_TRUST_ENABLED=true`. It runs only against an explicitly authorized disposable server, transitions the exact global variable, checks expected-state mismatch, and restores the original value through the MCP.

The `create_append_only_trigger` integration test additionally requires `MYSQL_MIGRATION_ADMIN_CREATE_APPEND_ONLY_TRIGGER_INTEGRATION_TEST=true`, `MYSQL_MIGRATION_ADMIN_CREATE_APPEND_ONLY_TRIGGER_INTEGRATION_CONFIRM=isolated-migration-trigger-create-drop`, `MYSQL_MIGRATION_ADMIN_CREATE_APPEND_ONLY_TRIGGER_ENABLED=true`, and a fresh `MYSQL_MIGRATION_TRIGGER_INTEGRATION_SCHEMA` value beginning with `mcp_migration_test_`. It creates and removes only fresh disposable tables and the exact trigger inside that schema.
