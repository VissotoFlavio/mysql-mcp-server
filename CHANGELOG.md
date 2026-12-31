# Changelog

## Unreleased

## 0.30.0 - 2026-12-30

- [#315](https://github.com/VissotoFlavio/mysql-mcp-server/issues/315) adds structured primary-key upserts.
- [#316](https://github.com/VissotoFlavio/mysql-mcp-server/issues/316) adds CHECK constraint inspection, creation and removal.
- [#317](https://github.com/VissotoFlavio/mysql-mcp-server/issues/317) distinguishes exact from capped DML preview counts.
- [#318](https://github.com/VissotoFlavio/mysql-mcp-server/issues/318) adds optional context-window approval scopes.
- [#319](https://github.com/VissotoFlavio/mysql-mcp-server/issues/319) exposes remembered scopes through `get_approval_status`.
- [#320](https://github.com/VissotoFlavio/mysql-mcp-server/issues/320) adds `revoke_approval` to clear consent and pending forms.

## 0.29.0 - 2026-12-30

- [#304](https://github.com/VissotoFlavio/mysql-mcp-server/issues/304) adds literal name searches across seven object kinds.
- [#305](https://github.com/VissotoFlavio/mysql-mcp-server/issues/305) and [#306](https://github.com/VissotoFlavio/mysql-mcp-server/issues/306) add bounded foreign-key graphs and direct dependency inspection.
- [#307](https://github.com/VissotoFlavio/mysql-mcp-server/issues/307), [#308](https://github.com/VissotoFlavio/mysql-mcp-server/issues/308), [#309](https://github.com/VissotoFlavio/mysql-mcp-server/issues/309) and [#310](https://github.com/VissotoFlavio/mysql-mcp-server/issues/310) add paged inventories of views, triggers, routines and scheduled events.

## 0.28.0 - 2026-12-30

- [#296](https://github.com/VissotoFlavio/mysql-mcp-server/issues/296) adds read-only EXPLAIN analysis with per-step findings and recommendations.
- [#297](https://github.com/VissotoFlavio/mysql-mcp-server/issues/297) and [#298](https://github.com/VissotoFlavio/mysql-mcp-server/issues/298) add duplicate and prefix index analysis and ordered lookup coverage recommendations.
- [#299](https://github.com/VissotoFlavio/mysql-mcp-server/issues/299) ranks statement fingerprints by cumulative latency without returning SQL text.

## 0.27.0 - 2026-12-30

- [#287](https://github.com/VissotoFlavio/mysql-mcp-server/issues/287), [#288](https://github.com/VissotoFlavio/mysql-mcp-server/issues/288), [#289](https://github.com/VissotoFlavio/mysql-mcp-server/issues/289), [#290](https://github.com/VissotoFlavio/mysql-mcp-server/issues/290) and [#291](https://github.com/VissotoFlavio/mysql-mcp-server/issues/291) add read-only snapshots of server health, table sizes, InnoDB lock waits, active queries and selected direct privileges.

## 0.26.0 - 2026-12-23

- [#282](https://github.com/VissotoFlavio/mysql-mcp-server/issues/282) adds optional approval for all SQL and writes in the current context window. Per-call approval remains the default.

## 0.25.0 - 2026-12-23

- [#277](https://github.com/VissotoFlavio/mysql-mcp-server/issues/277) adds `execute_sql` for one arbitrary statement, including unfiltered writes. All writes now need an interactive MCP approval. Migration switches are ignored and confirmation strings are optional. Clients without form elicitation can continue to use dedicated read-only tools.

## 0.24.0 - 2026-12-02

- [#272 — fix: normalize MySQL binary-log boolean metadata](https://github.com/VissotoFlavio/mysql-mcp-server/issues/272): accepts only the native, numeric, and textual MySQL boolean representations for the two safe binary-log prerequisite variables while retaining fail-closed handling for all other values.

- [#261 — feat: add bounded binary-log trigger prerequisite control](https://github.com/VissotoFlavio/mysql-mcp-server/issues/261): adds independently enabled inspection and confirmed, preflighted, verified transitions for only `log_bin_trust_function_creators`.

- [#260 — feat: add column-scoped migration privileges and revocation](https://github.com/VissotoFlavio/mysql-mcp-server/issues/260): extends structured migration grants to existing column sets and adds independently enabled, confirmed, audited, redacted privilege revocation at schema, table, and column scope.

- [#262 — fix: clarify bounded read-only query diagnostics](https://github.com/VissotoFlavio/mysql-mcp-server/issues/262): accepts source-free single-row projections, preserves literal result limits for data-source queries, and returns stable sanitized policy, limit, authorization, connection, timeout, response-size, and execution diagnostics.

## 0.23.0 - 2026-12-02

- [#252 — cover TLS migration bootstrap in disposable E2E](https://github.com/VissotoFlavio/mysql-mcp-server/issues/252): requires verified TLS in the disposable MySQL runtime and verifies a `caching_sha2_password` migration principal through real MCP and CLI paths.

- [#251 — guide TLS migration profile bootstrap](https://github.com/VissotoFlavio/mysql-mcp-server/issues/251): adds optional verified TLS setup to the local-profile wizard and documents role separation, secure certificate handling, and redacted connectivity diagnosis.

- [#250 — add redacted verify-config connection diagnostics](https://github.com/VissotoFlavio/mysql-mcp-server/issues/250): classifies explicit connectivity verification failures into stable TLS, authentication, network, or generic codes without emitting driver text or connection details.

- [#249 — enforce verified TLS profile contract](https://github.com/VissotoFlavio/mysql-mcp-server/issues/249): requires TLS hostname identity verification and a complete client certificate/key pair before the MySQL driver is initialized.

## 0.22.0 - 2026-12-01

- [#237 — gate release candidates on E2E validation](https://github.com/VissotoFlavio/mysql-mcp-server/issues/237): runs disposable MySQL E2E in release pull request CI, supports `rp retest`, and requires a successful E2E check for the candidate's exact source commit.

- [#235 — cover migration administration end to end](https://github.com/VissotoFlavio/mysql-mcp-server/issues/235): verifies principal creation, privilege effects, all six trigger timing/event combinations, and sanitized audit and error outcomes on disposable MySQL. Fixes MySQL 8.4 compatibility for account passwords and trigger creation.

- [#236 — task: cover destructive DDL MCP capabilities and recovery cleanup end to end](https://github.com/VissotoFlavio/mysql-mcp-server/issues/236): exercises truncate, index/view/table/column/schema removal and cleanup recovery through real MCP stdio against disposable MySQL fixtures. It also accepts MySQL's variable `DROP SCHEMA` object count only when post-execution metadata confirms the schema is absent, with sanitized audit/error coverage.

- [#234 — task: cover schema and structural DDL MCP capabilities end to end](https://github.com/VissotoFlavio/mysql-mcp-server/issues/234): exercises isolated schema creation, tables, views, indexes, column evolution, table rename and foreign-key lifecycle through real MCP stdio against disposable MySQL fixtures, with metadata verification and sanitized audit/error coverage.

- [#230 — task: cover DML MCP capabilities end to end](https://github.com/VissotoFlavio/mysql-mcp-server/issues/230): exercises insert, bounded update/delete previews and writes, zero-match handling, bounded read verification, rejected input, redacted audit events and no-automatic-retry outcomes through real MCP stdio against disposable MySQL fixtures.

- [#233 — task: cover connectivity and read-only MCP capabilities end to end](https://github.com/VissotoFlavio/mysql-mcp-server/issues/233): runs profile-based discovery, description, relationship, bounded query and EXPLAIN coverage through real MCP stdio against disposable relational fixtures, including rejected query shapes and sanitized database errors.

- [#232 — task: build real MCP stdio E2E harness with ephemeral profiles](https://github.com/VissotoFlavio/mysql-mcp-server/issues/232): adds a reusable built-server harness that provisions isolated reader, writer/DDL and migration-administration profiles with synthetic secrets, drives each profile through MCP stdio, provides deterministic fixtures and cleanup registration, and redacts failure diagnostics.

- [#231 — task: provision disposable MySQL runtime for local E2E development](https://github.com/VissotoFlavio/mysql-mcp-server/issues/231): adds a Docker Compose MySQL 8.4 runtime and an explicit local lifecycle check that generates ephemeral credentials, verifies an isolated anchor connection, and removes containers, networks and volumes.

- [#224 — task: add declarative migration triggers](https://github.com/VissotoFlavio/mysql-mcp-server/issues/224): registers opt-in `create_append_only_trigger` for all MySQL `BEFORE`/`AFTER` and `INSERT`/`UPDATE`/`DELETE` combinations. Callers declare source, destination and mappings; the MCP builds only a canonical row-level `INSERT` body with exact metadata preflight, target-bound confirmation, redacted audit and safe outcomes.

- [#223 — task: add structured migration grants](https://github.com/VissotoFlavio/mysql-mcp-server/issues/223): registers opt-in `grant_migration_privileges` for one existing account and one existing schema/table target. The tool accepts structurally valid privilege names without a business allowlist, while retaining canonical SQL, preflight, target-bound confirmation, redacted audit and safe outcomes.

- [#222 — task: add bounded migration-principal creation tool](https://github.com/VissotoFlavio/mysql-mcp-server/issues/222): registers opt-in `create_migration_principal` with strict account input, a local credential reference, target-bound confirmation, exact absence preflight, prepared password parameter, redacted audit, and safe conflict/permission/unknown outcomes. MySQL host wildcards remain available when chosen by the operator.

- [#221 — task: establish migration-administration security and audit foundation](https://github.com/VissotoFlavio/mysql-mcp-server/issues/221): adds disabled-by-default, independent migration-administration capability configuration, strict server-resolved password references, deterministic target-bound confirmation and redacted audit/outcome contracts. No principal, grant or trigger tool is registered by this task.

## 0.21.0 - 2026-11-30

- [#216 — task: add cross-platform local MCP profiles](https://github.com/VissotoFlavio/mysql-mcp-server/issues/216): adds a per-user, strict local profile file, an interactive `init-config` wizard, explicit connectivity verification and safe profile removal. Complete direct environment configuration remains supported for automation; profile configuration never changes database users, grants, schema, or data.

## 0.20.0 - 2026-11-30

- [#211 — story: remove MCP usage gates from structured write capabilities](https://github.com/VissotoFlavio/mysql-mcp-server/issues/211): makes structured DML and DDL tools available without local capability flags, confirmation tokens, metadata-completeness attestations, or drop-schema allowlists. MySQL privileges, bounded structured input, metadata validation, auditing, and no-automatic-retry behavior remain in effect.

- [#209 — fix: expose configured drop_table tool to Codex clients](https://github.com/VissotoFlavio/mysql-mcp-server/issues/209): documents the three required Codex launch opt-ins, restart and safe diagnosis flow, and verifies actual MCP tool registration for complete and incomplete configurations.
- [#202 — ddl: safe incremental capabilities](https://github.com/VissotoFlavio/mysql-mcp-server/issues/202): work in progress; adds the strict structured input and canonical SQL builder for one numeric `CHECK` comparison. MCP execution, metadata and existing-data preflight, defaults, and joined views are pending.
- [#207 — fix: close MySQL pool on stdio disconnect](https://github.com/VissotoFlavio/mysql-mcp-server/issues/207): closes the database pool once when the MCP client ends the stdio transport, including stdin EOF, while preserving signal and startup-failure cleanup.
- [#200 — dml: require preview-bound update and delete confirmations](https://github.com/VissotoFlavio/mysql-mcp-server/issues/200): adds bounded read-only impact previews and short-lived, single-use confirmations bound to the exact normalized request and revalidated target metadata; preview, audit, and public evidence expose no row values.
- [#199 — discovery: add relational metadata inspection and pagination](https://github.com/VissotoFlavio/mysql-mcp-server/issues/199): adds bounded, expiring opaque discovery cursors, non-secret column planning metadata, and bounded secondary-index plus inbound/outbound foreign-key inspection without returning default values, index expressions, definitions, or database rows.

## 0.19.2 - 2026-11-12

- [#192 — docs: improve onboarding and safe first use](https://github.com/VissotoFlavio/mysql-mcp-server/issues/192): make `.env.example` copyable after filling only required connection values, add template and installed-package smoke coverage, improve the README landing page and first-use prompts, package the onboarding illustration, clarify the read-only/opt-in boundary, and add package onboarding, Codex, configuration, and troubleshooting guidance.

## 0.19.1 - 2026-11-11

- [#188 — docs: tornar instalação do pacote e configuração MCP acessíveis](https://github.com/VissotoFlavio/mysql-mcp-server/issues/188): organiza o quick start para instalação sem clone, configuração local não versionada, uso inicial via MCP, capacidades por opt-in e documentação sanitizada incluída no pacote.

## 0.19.0 - 2026-11-11

- [#82 — ddl: expose controlled `drop_schema` MCP tool](https://github.com/VissotoFlavio/mysql-mcp-server/issues/82): strict destructive opt-in, exact schema allowlist excluding `MYSQL_DATABASE` and protected system schemas, fail-closed InnoDB base-table eligibility anchored by durable `TABLE_ID`, single-use scoped confirmation, sanitized audit/outcomes, post-execution verification, least-privilege metadata guidance, backup/recovery and controlled-maintenance-window guidance, and a separately guarded disposable-schema integration owner.

## 0.18.0 - 2026-11-09

- [#80 — ddl: expose controlled `truncate_table` MCP tool](https://github.com/VissotoFlavio/mysql-mcp-server/issues/80): separate destructive opt-in, target-bound metadata confirmation, foreign-key fail-closed preflight, sanitized audit/outcomes, stable TRUNCATE effects, and no automatic retry.

## 0.17.0 - 2026-11-09

- [#79 — feat: add controlled `drop_table`](https://github.com/VissotoFlavio/mysql-mcp-server/issues/79): separate destructive opt-in, target-bound metadata revision confirmation, fail-closed dependency preflight, sanitized audit/outcomes, post-execution verification, and no automatic retry.

## 0.16.0 - 2026-11-09

- [#78 — feat: add controlled `alter_table_drop_column`](https://github.com/VissotoFlavio/mysql-mcp-server/issues/78): separate strict opt-in and metadata-visibility attestation, exact `DROP_COLUMN` confirmation, fail-closed dependency preflight, sanitized audit/outcomes, post-execution verification, and no automatic retry guidance.

## 0.15.0 - 2026-11-08

- [#81 — feat: add controlled `create_schema`](https://github.com/VissotoFlavio/mysql-mcp-server/issues/81)

## 0.14.0 - 2026-11-08

- [#84 — feat: add controlled `drop_view`](https://github.com/VissotoFlavio/mysql-mcp-server/issues/84)

## 0.13.0 - 2026-11-08

- [#83 — feat: add controlled projection-only `create_view`](https://github.com/VissotoFlavio/mysql-mcp-server/issues/83)

## 0.12.0 - 2026-11-08

- [#76 — ddl: expose controlled alter_table_drop_foreign_key MCP tool](https://github.com/VissotoFlavio/mysql-mcp-server/issues/76)

## 0.11.0 - 2026-11-06

- [#75 — ddl: expose controlled drop_index MCP tool](https://github.com/VissotoFlavio/mysql-mcp-server/issues/75)

## 0.10.0 - 2026-11-06

- [#77 — ddl: expose controlled alter_table_modify_column MCP tool](https://github.com/VissotoFlavio/mysql-mcp-server/issues/77)

## 0.9.0 - 2026-11-06

- [#73 — ddl: expose controlled rename_table MCP tool](https://github.com/VissotoFlavio/mysql-mcp-server/issues/73)

## 0.8.0 - 2026-11-06

- [#72 — ddl: expose controlled alter_table_rename_column MCP tool](https://github.com/VissotoFlavio/mysql-mcp-server/issues/72)

## 0.7.0 - 2026-11-06

- [#74 — ddl: expose controlled alter_table_add_foreign_key MCP tool](https://github.com/VissotoFlavio/mysql-mcp-server/issues/74)

## 0.6.0 - 2026-11-06

- [#70 — ddl: expose controlled create_unique_index MCP tool](https://github.com/VissotoFlavio/mysql-mcp-server/issues/70)

## 0.5.0 - 2026-11-06

- [#71 — ddl: expose controlled alter_table_add_column MCP tool](https://github.com/VissotoFlavio/mysql-mcp-server/issues/71)

## 0.4.0 - 2026-11-06

- [#69 — ddl: expose controlled create_index MCP tool](https://github.com/VissotoFlavio/mysql-mcp-server/issues/69)

## 0.3.0 - 2026-11-05

- [#66 — ci: generate an installable package candidate from a release pull request](https://github.com/VissotoFlavio/mysql-mcp-server/issues/66)

- [#64 — ci: publish a GitHub Release after a merged release branch](https://github.com/VissotoFlavio/mysql-mcp-server/issues/64)

- [#61 — test: support DDL integration with one simultaneous connection](https://github.com/VissotoFlavio/mysql-mcp-server/issues/61)

- [#54 — docs: document and validate the controlled CREATE TABLE workflow](https://github.com/VissotoFlavio/mysql-mcp-server/issues/54)

- [#53 — feat: expose controlled create_table MCP tool](https://github.com/VissotoFlavio/mysql-mcp-server/issues/53)

- [#52 — feat: add sanitized DDL auditing and outcomes](https://github.com/VissotoFlavio/mysql-mcp-server/issues/52)

- [#51 — feat: add capability-bound CREATE TABLE execution](https://github.com/VissotoFlavio/mysql-mcp-server/issues/51)

- [#50 — feat: validate structured CREATE TABLE specifications](https://github.com/VissotoFlavio/mysql-mcp-server/issues/50)
- [#49 — feat: add opt-in DDL feature configuration](https://github.com/VissotoFlavio/mysql-mcp-server/issues/49)

## 0.2.0 - 2026-10-23

- [#35 — docs: consolidate DML validation and sanitized workflow](https://github.com/VissotoFlavio/mysql-mcp-server/issues/35)

- [#34 — feat: implement bounded delete_rows tool](https://github.com/VissotoFlavio/mysql-mcp-server/issues/34)
- [#32 — feat: add bounded update_rows tool](https://github.com/VissotoFlavio/mysql-mcp-server/issues/32)
- [#33 — feat: add controlled insert_rows tool](https://github.com/VissotoFlavio/mysql-mcp-server/issues/33)
- [#31 — feat: add sanitized audit logging and safe errors](https://github.com/VissotoFlavio/mysql-mcp-server/issues/31)
- [#28 — feat: add structured filters with safe SQL generation](https://github.com/VissotoFlavio/mysql-mcp-server/issues/28)

## 0.1.0 - 2026-10-18

- [#2 — feat: add direct MySQL connection layer](https://github.com/VissotoFlavio/mysql-mcp-server/issues/2)
- [#3 — feat: list accessible schemas and tables](https://github.com/VissotoFlavio/mysql-mcp-server/issues/3)
- [#4 — feat: describe tables and columns](https://github.com/VissotoFlavio/mysql-mcp-server/issues/4)
- [#5 — feat: support parameterized read-only SELECT queries](https://github.com/VissotoFlavio/mysql-mcp-server/issues/5)
- [#6 — feat: add EXPLAIN query analysis](https://github.com/VissotoFlavio/mysql-mcp-server/issues/6)
- [#7 — security: enforce the read-only execution boundary](https://github.com/VissotoFlavio/mysql-mcp-server/issues/7)
- [#14 — ci: define application validation workflow](https://github.com/VissotoFlavio/mysql-mcp-server/issues/14)
- [#16 — docs: make README installation-ready and AI-agent-ready](https://github.com/VissotoFlavio/mysql-mcp-server/issues/16)
- [#18 — docs: explain value, use cases, security limits, and safe demo](https://github.com/VissotoFlavio/mysql-mcp-server/issues/18)
- [#20 — ci: open a branch-based master-to-develop backport pull request](https://github.com/VissotoFlavio/mysql-mcp-server/issues/20)
- [#26 — feat: add opt-in DML configuration flag](https://github.com/VissotoFlavio/mysql-mcp-server/issues/26)
- [#27 — feat: validate tables, columns, and keys before writes](https://github.com/VissotoFlavio/mysql-mcp-server/issues/27)
- [#29 — feat: add shared DML input validation and limits](https://github.com/VissotoFlavio/mysql-mcp-server/issues/29)
- [#30 — feat: create controlled internal DML execution path](https://github.com/VissotoFlavio/mysql-mcp-server/issues/30)
