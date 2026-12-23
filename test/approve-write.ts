import type { InMemoryTransport } from '@modelcontextprotocol/server';

export function approveWrite(client: InMemoryTransport, message: Parameters<NonNullable<InMemoryTransport['onmessage']>>[0]) {
  if (!('method' in message) || message.method !== 'elicitation/create' || !('id' in message)) return false;
  void client.send({ jsonrpc: '2.0', id: message.id, result: { action: 'accept', content: { approve: true } } });
  return true;
}
