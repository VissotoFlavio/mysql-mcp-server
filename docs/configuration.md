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

Optional numeric fields are `port`, `poolLimit`, `queueLimit`, `connectTimeoutMs`, `queryTimeoutMs`, and `idleTimeoutMs`; they use the same bounds and defaults as the direct environment variables below. Optional `tls` fields are `enabled`, `caFile`, `certFile`, and `keyFile`. Certificate files require `enabled: true`; peer verification is always enabled.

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

## Authorization

The MCP server does not grant, elevate, or switch MySQL permissions. Grant only the MySQL privileges appropriate for the account and target schemas. Structured tools still validate identifiers, input bounds, target shape, and relevant metadata; they do not expose arbitrary SQL or dynamic connection settings.

`DROP`, `TRUNCATE`, and other irreversible operations execute directly from their structured input. They remain audited, never retry automatically after uncertain outcomes, and should be followed by read-only verification.

## Integration tests

Variables beginning with `MYSQL_*_INTEGRATION_TEST` and matching confirmation variables guard repository integration tests only. They are not runtime capability switches. Set them only for an explicitly authorized, disposable target; never place real credentials or production object names in committed files or public evidence.
