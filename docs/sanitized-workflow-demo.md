# Sanitized workflow demo

This example uses placeholders only. Do not copy real hostnames, passwords, schema names, table names, row values, or identifiers into issues, logs, or pull requests.

1. Discover the permitted target with `list_accessible_schemas`, `list_accessible_tables`, and `describe_table`.
2. For DML, call a structured tool directly. For example, `update_rows` accepts `{ schema, table, values, filters, limit, reason }`; `delete_rows` accepts `{ schema, table, filters, limit, reason }`. Preview tools remain available for impact inspection but are not a required execution step.
3. For DDL, call the matching structured tool directly. `drop_view` accepts `{ schema, view, reason }`; `drop_table` and `truncate_table` accept `{ schema, table, reason }`; `alter_table_drop_column` accepts `{ schema, table, column, reason }`; and `drop_schema` accepts `{ schema, reason }`.
4. Inspect the target after the operation. If the outcome is unknown, verify state before considering a new request; the server never retries a mutation automatically.

All currently registered tools validate bounded input and construct canonical SQL internally. Arbitrary SQL, connection switching, credential changes, user management, grants, `IF EXISTS`, cascades, and multiple-target destructive statements are not part of this MCP surface. A disabled foundation exists for future bounded migration-administration tools, but it exposes no principal, grant or trigger operation yet.

MySQL privileges remain the authorization boundary for every mutation.

## Isolated integration validation

Repository integration tests require their own explicit `MYSQL_*_INTEGRATION_TEST` and confirmation variables. These values are test guards, not runtime feature gates. Use only a disposable authorized target and redact all connection details and object names from public evidence.
