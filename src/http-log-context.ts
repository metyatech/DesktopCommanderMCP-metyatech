import { AsyncLocalStorage } from 'node:async_hooks';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';

const current = new AsyncLocalStorage<Server>();

export function runWithHttpMcpLogger<T>(server: Server, operation: () => T): T {
  return current.run(server, operation);
}

export function getHttpMcpLogger(): Server | undefined {
  return current.getStore();
}
