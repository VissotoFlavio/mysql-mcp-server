# Codex client setup

[Back to README](../../README.md) · [Getting started](../getting-started.md)

Codex can launch the server as a local stdio child process. Add the following entry to the Codex MCP configuration file, preserving the absolute paths for your machine:

- POSIX: `~/.codex/config.toml`
- Windows PowerShell: `$env:USERPROFILE\.codex\config.toml`

```toml
[mcp_servers.mysql-local]
command = "node"
args = [
  "--env-file=/absolute/path/to/mysql-mcp-server/.env",
  "/absolute/path/to/mysql-mcp-server/node_modules/mysql-mcp-server/dist/server.js",
]
```

On Windows, use Windows paths in the string values, for example:

```toml
[mcp_servers.mysql-local]
command = "node"
args = [
  "--env-file=C:\\path\\to\\mysql-mcp-server\\.env",
  "C:\\path\\to\\mysql-mcp-server\\node_modules\\mysql-mcp-server\\dist\\server.js",
]
```

Do not put `MYSQL_PASSWORD`, a connection string, TLS key material, or other secrets in `config.toml`. If the client or supervisor supports environment injection, pass the four required `MYSQL_*` values there and remove the `--env-file` argument.

After saving the entry, fully restart or reload Codex. In a new conversation, confirm that `mysql-local` exposes the five read-only tools before asking for DML or DDL. If the tools do not appear, check the paths and the stderr diagnostics described in [Troubleshooting](../troubleshooting.md); stdout must remain reserved for MCP messages.

## Enable controlled `drop_table`

`drop_table` is intentionally absent unless the process that starts the MCP server receives all three exact values below:

```text
MYSQL_DDL_ENABLED=true
MYSQL_DDL_DROP_TABLE_ENABLED=true
MYSQL_DDL_DROP_TABLE_METADATA_COMPLETE=true
```

When your Codex entry uses environment injection or a PowerShell launcher, add the two `MYSQL_DDL_DROP_TABLE_*` assignments alongside the existing DDL assignment. Keep passwords, connection strings, and TLS material out of `config.toml` and command output.

Set the metadata-completeness attestation only after confirming that the configured account can inspect all relevant foreign keys, dependent views, and triggers. Then fully restart or reconnect Codex and inspect the MCP tool inventory in a new conversation. If `drop_table` remains absent, verify the three values are lowercase `true` in the launching process; an invalid supplied value stops startup with a field-specific, credential-free diagnostic.

Availability does not authorize a table removal. Before a call, use `describe_table` for the exact target, obtain explicit confirmation for the target-bound `DROP_TABLE:<metadataRevision>` value, and verify the result through metadata. The tool accepts no SQL, `IF EXISTS`, `CASCADE`, or multiple targets.
