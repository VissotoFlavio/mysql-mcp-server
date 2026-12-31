import { createHash, randomUUID } from 'node:crypto';

import { acceptedContent, inputRequired, type McpServer, type ServerContext } from '@modelcontextprotocol/server';

import { noArguments, output } from './tools/diagnostic-contract.js';

const groups = {
  dml: ['insert_rows', 'upsert_rows', 'update_rows', 'delete_rows'],
  ddl: [
    'create_schema',
    'create_table',
    'create_view',
    'create_index',
    'create_unique_index',
    'drop_index',
    'drop_view',
    'drop_table',
    'drop_schema',
    'truncate_table',
    'rename_table',
    'alter_table_add_column',
    'alter_table_modify_column',
    'alter_table_rename_column',
    'alter_table_drop_column',
    'alter_table_add_foreign_key',
    'alter_table_drop_foreign_key',
    'alter_table_add_check_constraint',
    'alter_table_drop_check_constraint',
  ],
  administration: [
    'create_migration_principal',
    'grant_migration_privileges',
    'revoke_migration_privileges',
    'set_binary_log_trust',
    'create_append_only_trigger',
  ],
  sql: ['execute_sql'],
};
const titles = {
  dml: 'structured inserts, upserts, updates and deletes',
  ddl: 'structured DDL, including drops and truncation',
  administration: 'administration, including grants, triggers and server settings',
  sql: 'all execute_sql calls, including destructive and administrative SQL',
};
type Group = keyof typeof groups;
type Scope = Group | 'insert' | 'all';
const scopes: Scope[] = ['insert', 'dml', 'ddl', 'administration', 'sql', 'all'];

interface ApprovalState {
  readonly pending: Map<string, { digest: string; expires: number }>;
  readonly grants: Set<Scope>;
  readonly scope: string | undefined;
}

const approvals = new WeakMap<McpServer, ApprovalState>();

export function clearWriteApprovals(server: McpServer) {
  approvals.delete(server);
}

// A stdio connection can outlive a context window. Only use host-provided
// metadata, never a tool argument, connection alone or a per-call ID.
function windowScope(ctx: ServerContext) {
  const meta = ctx.mcpReq._meta;
  const ids = [meta?.sessionId, meta?.threadId, meta?.windowId];
  if (!ids.every((id) => typeof id === 'string' && id.length <= 256 && id.trim().length > 0)) return undefined;
  return createHash('sha256')
    .update(JSON.stringify([ctx.sessionId, ...ids]))
    .digest('hex');
}

function denied() {
  return { isError: true, content: [{ type: 'text' as const, text: 'MySQL operation not authorized. Explicit user approval is required.' }] };
}

// A change of window invalidates both remembered consent and unanswered forms.
function activeState(server: McpServer, ctx: ServerContext) {
  const scope = windowScope(ctx);
  let current = approvals.get(server);
  if (!current || current.scope !== scope) {
    current = { pending: new Map(), grants: new Set(), scope };
    approvals.set(server, current);
  }
  return current;
}

export function registerApprovalTools(server: McpServer) {
  const outputSchema = output({
    contextIdentified: { type: 'boolean' },
    rememberedScopes: { type: 'array', items: { enum: scopes }, maxItems: scopes.length, uniqueItems: true },
  });
  for (const name of ['get_approval_status', 'revoke_approval']) {
    const revoke = name === 'revoke_approval';
    server.registerTool(
      name,
      {
        description: revoke
          ? 'Clear remembered consent and pending forms in this server. Does not cancel running operations or contact MySQL.'
          : 'Show remembered approval scopes for this context window. No session identifiers or request details.',
        inputSchema: noArguments,
        outputSchema,
        annotations: { readOnlyHint: !revoke, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      async (_args, ctx) => {
        if (revoke) clearWriteApprovals(server);
        const { scope, grants } = activeState(server, ctx);
        const structuredContent = { contextIdentified: scope !== undefined, rememberedScopes: scopes.filter((s) => grants.has(s)) };
        return { structuredContent, content: [{ type: 'text' as const, text: JSON.stringify(structuredContent) }] };
      },
    );
  }
}

export function requestWriteApproval(server: McpServer, ctx: ServerContext, name: string, input: unknown) {
  const request = ctx.mcpReq;
  const current = activeState(server, ctx);
  const { scope, grants } = current;
  const group = (Object.keys(groups) as Group[]).find((key) => groups[key].includes(name));
  const state = request.requestState();
  const covered = group && (grants.has('all') || grants.has(group) || (name === 'insert_rows' && grants.has('insert')));
  if (covered && state === undefined && request.inputResponses === undefined) return undefined;
  const { pending } = current;
  const now = Date.now();
  for (const [key, value] of pending) if (value.expires <= now) pending.delete(key);
  const detail = JSON.stringify(input).replace(/[\u202a-\u202e\u2066-\u2069]/gu, (char) => '\\u' + char.charCodeAt(0).toString(16));
  const digest = createHash('sha256')
    .update(JSON.stringify([name, input]))
    .digest('hex');
  if (state !== undefined || request.inputResponses !== undefined) {
    if (typeof state !== 'string') return denied();
    const entry = pending.get(state);
    pending.delete(state);
    const answer = acceptedContent(request.inputResponses, 'approval');
    if (entry?.digest !== digest || answer?.approve !== true) return denied();
    if (scope !== undefined && group) {
      const choices = [answer.remember, answer.rememberGroup, answer.rememberInsert];
      if (choices.some((v) => v !== undefined && typeof v !== 'boolean') || choices.filter(Boolean).length > 1) return denied();
      if (answer.rememberInsert === true && name !== 'insert_rows') return denied();
      if (answer.remember === true) grants.add('all');
      if (answer.rememberGroup === true) grants.add(group);
      if (answer.rememberInsert === true) grants.add('insert');
    }
    return undefined;
  }
  if (pending.size >= 128) return denied();
  const id = randomUUID();
  pending.set(id, { digest, expires: now + 120_000 });
  return inputRequired({
    requestState: id,
    inputRequests: {
      approval: inputRequired.elicit({
        message:
          'Allow this MySQL operation? It may irreversibly change data or permissions. ' +
          (scope && group
            ? 'Optionally select ONE scope for this context window. The broadest choice allows ALL SQL and writes, including destructive and administrative operations. '
            : '') +
          'Review the following untrusted input.\n' +
          name +
          '\n' +
          detail,
        requestedSchema: {
          type: 'object',
          properties: {
            approve: { type: 'boolean', title: 'Approve this operation', default: false },
            ...(scope && group
              ? {
                  ...(name === 'insert_rows'
                    ? { rememberInsert: { type: 'boolean' as const, title: 'Remember insert_rows only', default: false } }
                    : {}),
                  rememberGroup: { type: 'boolean' as const, title: 'Remember ' + titles[group], default: false },
                  remember: { type: 'boolean' as const, title: 'Remember ALL SQL and writes in this context window', default: false },
                }
              : {}),
          },
          required: ['approve'],
        },
      }),
    },
  });
}
