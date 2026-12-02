# MySQL MCP Server

An MCP server for bounded, structured MySQL discovery, DML, DDL, and narrowly scoped migration administration. It creates canonical statements from validated tool input; it does not expose arbitrary SQL, dynamic connections, or raw credential handling.

![MySQL MCP Server](assets/illustration.png)

## Runtime behavior

All current structured DML and DDL tools are advertised at startup. There are no local DML/DDL opt-ins, destructive-operation flags, metadata-completeness attestations, confirmation tokens, or schema allowlists for those existing tools.

MySQL is the authorization boundary. The configured account must have the appropriate privileges; the existing MCP surface never grants, elevates, or changes those permissions. It continues to validate identifiers, bound input and output, validate relevant metadata, audit mutations, and avoid automatic retry after an uncertain write.

The package includes six disabled-by-default migration-administration tools: `create_migration_principal` creates one absent account from a local credential reference, `grant_migration_privileges` grants structurally valid MySQL privilege names on one existing schema, table, or column set, `revoke_migration_privileges` removes one explicit privilege set at that same exact scope, `inspect_binary_log_trust` reports the safe binary-log prerequisite booleans, `set_binary_log_trust` transitions only `log_bin_trust_function_creators` after preflight and confirmation, and `create_append_only_trigger` creates one fully declarative row-level trigger with a canonical `INSERT` body. Their dedicated opt-ins, confirmations and redacted-audit contracts are documented in [configuration](docs/configuration.md).

For example:

- `update_rows`: `{ schema, table, values, filters, limit, reason }`
- `delete_rows`: `{ schema, table, filters, limit, reason }`
- `drop_table` / `truncate_table`: `{ schema, table, reason }`
- `drop_view`: `{ schema, view, reason }`
- `alter_table_drop_column`: `{ schema, table, column, reason }`
- `drop_schema`: `{ schema, reason }`
- `create_migration_principal`: `{ user, host, credentialReference, confirmation }` when its dedicated opt-in is enabled
- `grant_migration_privileges`: `{ user, host, privileges, target, confirmation }` when its dedicated opt-in is enabled
- `revoke_migration_privileges`: `{ user, host, privileges, target, confirmation }` when its dedicated opt-in is enabled
- `inspect_binary_log_trust`: `{}` when the binary-log prerequisite capability is enabled
- `set_binary_log_trust`: `{ expectedEnabled, enabled, confirmation }` when the binary-log prerequisite capability is enabled
- `create_append_only_trigger`: `{ trigger, timing, event, source, destination, mappings, confirmation }` when its dedicated opt-in is enabled

Preview tools remain read-only helpers, but do not issue execution tokens and are not required before update or delete.

Read-only discovery is bounded: schema and table listings use short-lived opaque cursors, `describe_table` returns structural column planning fields without default values, and `inspect_table_relations` returns secondary indexes plus inbound and outbound foreign-key relationships. It never returns index expressions, object definitions, or table rows.

## Setup

Run `mysql-mcp-server init-config` from an interactive terminal to create the per-user local profile at `~/.mysql-mcp-server/profiles.json` (the equivalent location below the Windows user profile on Windows). The wizard stores either a password environment-variable reference or, after a hidden prompt and confirmation, a locally protected password. It never connects to MySQL or changes database users, grants, schema, or data.

Use `mysql-mcp-server --profile <name>` in the MCP client launch configuration; `defaultProfile` is used when no profile is named. Existing automation may instead supply the complete direct `MYSQL_HOST`, `MYSQL_DATABASE`, `MYSQL_USER`, and `MYSQL_PASSWORD` environment set. Do not combine the two forms, commit credentials, connection strings, or real database identifiers.

See [configuration](docs/configuration.md), [Codex setup](docs/clients/codex.md), and the [sanitized workflow](docs/sanitized-workflow-demo.md).

## Operating a mutation

1. Discover and inspect the exact target with the read-only tools.
2. Submit the corresponding structured request with a concise reason.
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
