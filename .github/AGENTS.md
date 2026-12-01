# MySQL MCP workflow guidance

- Preserve the distinction between CI validation, internal package candidates
  and any future distribution decision.
- Use only the runner-local disposable MySQL runtime for database operations
  in Release E2E. Workflows must never access external or production databases
  or store database credentials.
- Candidate generation must preserve its exact branch, check and immutable
  commit requirements. Keep workflow permissions minimal.
