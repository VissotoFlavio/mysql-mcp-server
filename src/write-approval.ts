import { createHash, randomUUID } from 'node:crypto';

import { acceptedContent, inputRequired, type McpServer, type ServerContext } from '@modelcontextprotocol/server';

const pendingByServer = new WeakMap<McpServer, Map<string, { digest: string; expires: number }>>();

function denied() {
  return { isError: true, content: [{ type: 'text' as const, text: 'MySQL operation not authorized. Explicit user approval is required.' }] };
}

// Keep only a single-use handle on the wire. Bind it to this server and the exact operation.
export function requestWriteApproval(server: McpServer, ctx: ServerContext, name: string, input: unknown) {
  const request = ctx.mcpReq;
  const pending = pendingByServer.get(server) ?? new Map<string, { digest: string; expires: number }>();
  pendingByServer.set(server, pending);
  const now = Date.now();
  for (const [key, value] of pending) if (value.expires <= now) pending.delete(key);
  const detail = JSON.stringify(input).replace(/[\u202a-\u202e\u2066-\u2069]/gu, (char) => '\\u' + char.charCodeAt(0).toString(16));
  const digest = createHash('sha256')
    .update(JSON.stringify([name, input]))
    .digest('hex');
  const state = request.requestState();
  if (state !== undefined || request.inputResponses !== undefined) {
    if (typeof state !== 'string') return denied();
    const entry = pending.get(state);
    pending.delete(state);
    if (entry?.digest !== digest || acceptedContent(request.inputResponses, 'approval')?.approve !== true) return denied();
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
          'Allow this MySQL operation once? It may irreversibly change data or permissions. Review the following untrusted input.\n' +
          name +
          '\n' +
          detail,
        requestedSchema: {
          type: 'object',
          properties: { approve: { type: 'boolean', title: 'Approve this operation', default: false } },
          required: ['approve'],
        },
      }),
    },
  });
}
