import { createHash, randomUUID } from 'node:crypto';

import { acceptedContent, inputRequired, type McpServer, type ServerContext } from '@modelcontextprotocol/server';

interface ApprovalState {
  readonly pending: Map<string, { digest: string; expires: number }>;
  approved: boolean;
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
export function requestWriteApproval(server: McpServer, ctx: ServerContext, name: string, input: unknown) {
  const request = ctx.mcpReq;
  const scope = windowScope(ctx);
  let current = approvals.get(server);
  if (!current || current.scope !== scope) {
    current = { pending: new Map(), approved: false, scope };
    approvals.set(server, current);
  }
  const state = request.requestState();
  if (current.approved && state === undefined && request.inputResponses === undefined) return undefined;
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
    if (scope !== undefined && answer.remember === true) current.approved = true;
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
          (scope
            ? 'Remembering approval allows ALL SQL and writes, including destructive and administrative operations, in this context window. '
            : '') +
          'Review the following untrusted input.\n' +
          name +
          '\n' +
          detail,
        requestedSchema: {
          type: 'object',
          properties: {
            approve: { type: 'boolean', title: 'Approve this operation', default: false },
            ...(scope ? { remember: { type: 'boolean' as const, title: "Don't ask again in this context window", default: false } } : {}),
          },
          required: ['approve'],
        },
      }),
    },
  });
}
