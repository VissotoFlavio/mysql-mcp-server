# Codex client setup

Configure the MCP launcher with the connection variables from [configuration](../configuration.md). Keep credentials in an untracked local file or the environment provided by your launcher; never commit them or paste them into pull requests.

No capability flags are required. Remove legacy entries such as `MYSQL_DML_ENABLED`, `MYSQL_DDL_ENABLED`, `MYSQL_DDL_DROP_TABLE_ENABLED`, metadata-completeness flags, and drop-schema allowlists. They do not control the current server.

The server advertises its structured read, DML, and DDL tools at startup. Availability does not grant database access: MySQL still accepts or rejects each operation according to the configured account's permissions.

For destructive work, provide the exact structured target and reason, then verify the outcome with discovery or `describe_table`. The server accepts no arbitrary SQL, does not change credentials or grants, and does not retry an uncertain mutation automatically.
