import { AsyncLocalStorage } from 'node:async_hooks';

export type ModernRequestContext = Readonly<{
  client: Readonly<{ name: string; version: string }>;
  clientShowsPanels: boolean;
}>;

const requestContext = new AsyncLocalStorage<ModernRequestContext>();

export function getModernRequestContext(): ModernRequestContext | undefined {
  return requestContext.getStore();
}

export function runWithModernRequestContext<T>(context: ModernRequestContext, operation: () => T): T {
  return requestContext.run(context, operation);
}
