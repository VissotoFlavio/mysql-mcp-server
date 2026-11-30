# MySQL MCP test guidance

- Keep unit tests deterministic and free of real databases, data, credentials
  or connection values.
- Integration tests are opt-in and must use an explicitly authorized isolated
  disposable database.
- Add focused coverage for structured-tool availability, audit, redaction and
  indeterminate-outcome behavior when those boundaries change.
