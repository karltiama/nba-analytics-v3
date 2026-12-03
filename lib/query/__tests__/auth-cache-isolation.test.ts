import { describe, expect, it, vi } from 'vitest';

vi.mock('@tanstack/react-query', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-query')>();
  const clear = vi.fn();
  class QueryClient {
    clear = clear;
  }
  return { ...actual, QueryClient };
});

describe('browser query cache isolation', () => {
  it('clearBrowserQueryClient drops the singleton cache', async () => {
    vi.resetModules();
    const { getBrowserQueryClient, clearBrowserQueryClient } = await import('@/lib/query/client');
    // Simulate browser
    const prev = globalThis.window;
    // @ts-expect-error test shim
    globalThis.window = globalThis.window ?? {};
    const client = getBrowserQueryClient();
    clearBrowserQueryClient();
    expect(client.clear).toHaveBeenCalled();
    globalThis.window = prev;
  });
});
