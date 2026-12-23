# Codex client setup

Configure the MCP launcher with the per-user profile from [configuration](../configuration.md). Run `mysql-mcp-server init-config` in a terminal first, then pass `--profile <name>` after the server path in the launcher arguments (or rely on `defaultProfile`). The wizard is never shown over MCP stdio. Keep credentials in the local profile file or the environment provided by your launcher; never commit them or paste them into pull requests.

Automation may use the complete direct `MYSQL_HOST`, `MYSQL_DATABASE`, `MYSQL_USER`, and `MYSQL_PASSWORD` environment set instead. It must not mix those connection variables with a local profile.

No capability flags are required. Remove legacy entries such as `MYSQL_DML_ENABLED`, `MYSQL_DDL_ENABLED`, `MYSQL_DDL_DROP_TABLE_ENABLED`, metadata-completeness flags, and drop-schema allowlists. They do not control the current server.

The server advertises its structured read, DML, and DDL tools at startup. Availability does not grant database access: MySQL still accepts or rejects each operation according to the configured account's permissions.

For destructive work, provide the exact structured target and reason, then verify the outcome with discovery or `describe_table`. Use `execute_sql` for one arbitrary statement. Verify that your client presents the MCP approval form before using writes. For a multi-step task, approve the first operation and check **Don’t ask again in this context window** if offered. This covers all SQL and writes until the window changes or the MCP disconnects. Leave it unchecked to review each call.
