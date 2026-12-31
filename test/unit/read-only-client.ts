import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';

import { InMemoryTransport, LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/server';

import { createMcpApplication } from '../../src/server.js';

import { validEnvironment } from './fixtures.js';

interface JsonRpcResponse {
  readonly id: number;
  readonly result?: Record<string, unknown>;
}

export function createApplication(query: (...args: unknown[]) => Promise<unknown>) {
  return createMcpApplication({
    environment: validEnvironment(),
    driver: {
      createPool() {
        return {
          query,
          async end() {},
        } as never;
      },
    },
  });
}

export async function connect(application: ReturnType<typeof createMcpApplication>) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const pending = new Map<number, (response: JsonRpcResponse) => void>();
  let requestId = 0;

  clientTransport.onmessage = (message) => {
    if (typeof message === 'object' && message !== null && 'id' in message && typeof message.id === 'number') {
      const response = message as JsonRpcResponse;
      pending.get(response.id)?.(response);
      pending.delete(response.id);
    }
  };

  await application.server.connect(serverTransport);
  await clientTransport.start();

  const request = async (method: string, params: Record<string, unknown>) => {
    const id = ++requestId;
    const response = new Promise<JsonRpcResponse>((resolve) => pending.set(id, resolve));
    await clientTransport.send({ jsonrpc: '2.0', id, method, params } as never);
    return response;
  };

  await request('initialize', {
    protocolVersion: LATEST_PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: 'unit-test', version: '1.0.0' },
  });
  await clientTransport.send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} } as never);

  return { request, close: () => application.close() };
}

export function toolText(response: JsonRpcResponse): string {
  const content = response.result?.content as ReadonlyArray<{ readonly type: string; readonly text: string }>;
  assert.equal(content[0]?.type, 'text');
  return content[0].text;
}

export async function setup(t: TestContext) {
  const calls: { sql: string; timeout: number; values: unknown }[] = [];
  let rows: unknown[] = [];
  const client = await connect(
    createApplication(async (options, values) => {
      calls.push({ ...(options as { sql: string; timeout: number }), values });
      return [rows, []];
    }),
  );
  t.after(() => client.close());
  async function request(name: string, args: object, data: unknown[] = []) {
    rows = data;
    const response = await client.request('tools/call', { name, arguments: args });
    assert.doesNotMatch(JSON.stringify(response), /secret/u);
    return response;
  }
  async function run(name: string, args: object, data: unknown[]) {
    const response = await request(name, args, data);
    assert(!response.result?.isError, toolText(response));
    const result = JSON.parse(toolText(response));
    assert.deepEqual(response.result?.structuredContent, result);
    return result;
  }
  return { calls, run, request, client };
}
