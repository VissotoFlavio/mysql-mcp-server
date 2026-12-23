# MySQL MCP Server project rules

## Agent guidance hierarchy

- Keep universal repository policy in this root `AGENTS.md`; use scoped files
  only for directory-specific guidance.
- Keep implemented security and operating behavior in `docs/`, and narrow
  reusable workflows in `.agents/skills/`.
- Read `docs/agent-guidance.md` before adding or changing rules or skills.
- Do not put database connection settings, credentials, MCP configuration or
  hooks in versioned agent guidance.

## GitHub and branches

- Run `gh auth status` first. Use `gh` for GitHub operations (issues, PRs,
  checks and merges) and Git for local history and branch transport.
  If `gh` is unavailable, report the blocker before using another interface.
- Never commit or push directly to `develop` or `master`, including force
  pushes and explicit refspecs. Check the destination before pushing.
  Integrate changes only through pull requests.
- Confirm the base explicitly before creating a non-release branch. Fetch
  from `origin` and fast-forward the base before branching. If it is missing
  or diverged, preserve local work and resolve the base with the user.
- Every delivery requires a GitHub issue, including releases and hotfixes.
  Confirm the issue exists or create it before branching.
- Every PR body must include `Closes #<issue-id>` with the actual issue
  number, e.g. `Closes #410`. For features and hotfixes, match the branch ID.
  GitHub processes closing keywords only for PRs targeting the default
  branch. When promoting changes to that branch, repeat a separate
  `Closes #...` line for each included issue still open, alongside the
  release issue when applicable.
- Verify CI on the current PR head and obtain explicit authorization
  before merging.
- Squash PRs into `develop` with `gh pr merge --squash`, except backports.
- Always use a merge commit (`gh pr merge --merge`) for releases from
  `release/*` to `master` and backports from `master` to `develop`.
  Never squash or rebase those PRs.

| Type    | Branch                      | From      | PR target |
| ------- | --------------------------- | --------- | --------- |
| Feature | `feature/<issue-id>-<slug>` | `develop` | `develop` |
| Release | `release/<version>`         | `develop` | `master`  |
| Fix     | `hotfix/<issue-id>-<slug>`  | `master`  | `master`  |

Use a numeric issue ID and a short lowercase, hyphenated slug, e.g.
`feature/410-redirect-www` or `hotfix/412-fix-login`. Use the project
version for releases, e.g. `release/1.2.0`. Reserve backports for automation.

## CI and delivery

- Before opening a PR, inspect the final diff, run relevant validation and
  update `CHANGELOG.md` when a change is release-facing.
- CI validates pull requests and may generate approved package candidates.
  Release E2E may mutate only the disposable MySQL instance it provisions on
  its own runner. CI must never access external or production databases or
  publish an npm package. Keep permissions minimal and secrets out of source
  control, logs and pull requests.
- Merge, release publication, database mutation and infrastructure changes
  require explicit user authorization.

## Database safety boundaries

- Ask for interactive approval by default for every mutation and every
  `execute_sql` call. Honor explicit remembered consent only in the same
  identified context window. Allow one arbitrary statement per call only
  through `execute_sql`. Keep connection settings outside tool inputs.
- Preserve structured tool validation, bounded input and output, sanitized
  audit and no automatic retry for uncertain outcomes.
- Never request, log or document real credentials, connection strings,
  database contents, or production schema names.
