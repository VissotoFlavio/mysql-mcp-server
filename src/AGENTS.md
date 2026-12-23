# MySQL MCP source guidance

- Keep discovery, previews and read-only queries separate from approved
  execution. Route all mutations through the shared approval helper.
- Confine arbitrary SQL to `execute_sql`. Disable multi-statement execution,
  dynamic connection inputs and unbounded export.
- Keep result limits, sanitized errors, prepared values, identifier validation
  and audit behavior intact.
- Read the applicable tool contract before changing query, DML or DDL behavior.
