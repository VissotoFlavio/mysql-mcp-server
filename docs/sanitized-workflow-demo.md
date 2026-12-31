# Sanitized workflow demo

This example uses placeholders only. Do not copy real hostnames, passwords, schema names, table names, row values, or identifiers into issues, logs, or pull requests.

1. Discover the permitted target with `list_accessible_schemas`, `list_accessible_tables`, and `describe_table`.
2. For DML, call a structured tool directly. For example, `update_rows` accepts `{ schema, table, values, filters, limit, reason }`; `delete_rows` accepts `{ schema, table, filters, limit, reason }`. Preview tools remain available for impact inspection but are not a required execution step.
3. For DDL, call the matching structured tool directly. `drop_view` accepts `{ schema, view, reason }`; `drop_table` and `truncate_table` accept `{ schema, table, reason }`; `alter_table_drop_column` accepts `{ schema, table, column, reason }`; and `drop_schema` accepts `{ schema, reason }`.
4. When prompted, approve only this operation or explicitly choose a scope for later operations in the same context window. Review it with `get_approval_status` and clear it with `revoke_approval`. For direct SQL, submit one statement to `execute_sql` and review the full text.
5. Inspect the target after the operation. If the outcome is unknown, verify state before considering a new request; the server never retries a mutation automatically.

Structured tools validate their inputs and build canonical statements. The separate `execute_sql` tool accepts arbitrary SQL, including writes affecting every row. See [interactive approval](configuration.md#interactive-approval).

MySQL privileges remain the authorization boundary for every mutation.

## Isolated integration validation

Repository integration tests require their own explicit `MYSQL_*_INTEGRATION_TEST` and confirmation variables. These values are test guards, not runtime feature gates. Use only a disposable authorized target and redact all connection details and object names from public evidence.
