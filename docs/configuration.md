# Configuration

The server reads only one MySQL connection profile. Write capabilities are always advertised as bounded, structured MCP tools; MySQL privileges are the authorization boundary.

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
