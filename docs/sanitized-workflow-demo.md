# Sanitized workflow demo

This example uses placeholders only. Do not copy real hostnames, passwords, schema names, table names, row values, or identifiers into issues, logs, or pull requests.

1. Discover the permitted target with `list_accessible_schemas`, `list_accessible_tables`, and `describe_table`.
2. For DML, call a structured tool directly. For example, `update_rows` accepts `{ schema, table, values, filters, limit, reason }`; `delete_rows` accepts `{ schema, table, filters, limit, reason }`. Preview tools remain available for impact inspection but are not a required execution step.
3. For DDL, call the matching structured tool directly. `drop_view` accepts `{ schema, view, reason }`; `drop_table` and `truncate_table` accept `{ schema, table, reason }`; `alter_table_drop_column` accepts `{ schema, table, column, reason }`; and `drop_schema` accepts `{ schema, reason }`.
4. Inspect the target after the operation. If the outcome is unknown, verify state before considering a new request; the server never retries a mutation automatically.

All currently registered tools validate bounded input and construct canonical SQL internally. `create_migration_principal` is available only with its dedicated opt-in and an approved local credential reference; it never accepts a password through MCP, verifies the exact account is absent, and records only redacted audit data. `grant_migration_privileges` requires its own opt-in, one existing account, a schema/table/column target, and a target-bound confirmation; `revoke_migration_privileges` has its own opt-in and removes only the requested structured privilege set from the same exact target. `inspect_binary_log_trust` reports only the relevant safe booleans, while `set_binary_log_trust` preflights, confirms, verifies, and changes only `log_bin_trust_function_creators`; restore its prior server-wide value after the migration. MySQL remains responsible for privilege authorization and applicability. `create_append_only_trigger` requires its own opt-in and a target-bound confirmation for caller-declared timing, event, source, destination and mappings; it creates a single canonical row-level `INSERT` body with no raw SQL input. Arbitrary SQL, connection switching, credential changes, `IF EXISTS`, cascades, and multiple-target destructive statements are not part of this MCP surface.

MySQL privileges remain the authorization boundary for every mutation.

## Isolated integration validation

Repository integration tests require their own explicit `MYSQL_*_INTEGRATION_TEST` and confirmation variables. These values are test guards, not runtime feature gates. Use only a disposable authorized target and redact all connection details and object names from public evidence.
