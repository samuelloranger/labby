import { afterEach, expect, test } from 'bun:test';
import { get } from 'svelte/store';
import { getStore, idFromEvent, initStream, markStale, retryIntegration } from './stores';

type Listener = (e: MessageEvent) => void;

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  listeners = new Map<string, Set<Listener>>();
  onopen: ((e: Event) => void) | null = null;
  onerror: ((e: Event) => void) | null = null;
  readyState = 0;

  constructor(public url: string) {
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: Listener) {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: Listener) {
    this.listeners.get(type)?.delete(listener);
  }

  close() {}

  emit(type: string, data: unknown) {
    const event = { data: JSON.stringify(data) } as MessageEvent;
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

const originalFetch = globalThis.fetch;
const OriginalEventSource = globalThis.EventSource;
let cleanupStream: (() => void) | null = null;

afterEach(() => {
  cleanupStream?.();
  cleanupStream = null;
  globalThis.fetch = originalFetch;
  globalThis.EventSource = OriginalEventSource;
  FakeEventSource.instances = [];
});

async function tick() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

async function startStream(
  id: number,
  initial: unknown,
  onRefresh?: () => Promise<Response>,
): Promise<FakeEventSource> {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://localhost');
    if (url.pathname === '/api/integrations') return Response.json([{ id }]);
    if (url.pathname === `/api/integrations/${id}/data`) return Response.json(initial);
    if (url.pathname === `/api/integrations/${id}/refresh` && onRefresh) return onRefresh();
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
  globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;
  cleanupStream = initStream();
  await tick();
  const source = FakeEventSource.instances[0];
  expect(source).toBeDefined();
  source.onopen?.(new Event('open'));
  await tick();
  await tick();
  return source;
}

test('idFromEvent parses int channel names', () => {
  expect(idFromEvent('int:1')).toBe(1);
  expect(idFromEvent('int:42')).toBe(42);
  expect(idFromEvent('monitor')).toBeNull();
  expect(idFromEvent('int:abc')).toBeNull();
});

test('getStore memoizes per integration id', () => {
  const a = getStore(7);
  const b = getStore(7);
  const c = getStore(8);
  expect(a).toBe(b);
  expect(a).not.toBe(c);
});

test('a newer SSE update is not overwritten by an in-flight retry response', async () => {
  let release!: (res: Response) => void;
  let refreshStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    refreshStarted = resolve;
  });
  const source = await startStream(701, { value: 0 }, () => {
    refreshStarted();
    return new Promise<Response>((resolve) => {
      release = resolve;
    });
  });
  source.emit('int:701', { value: 1 });
  expect(get(getStore(701)).data).toEqual({ value: 1 });

  const pending = retryIntegration(701);
  await started;
  source.emit('int:701', { value: 2 });
  expect(get(getStore(701)).data).toEqual({ value: 2 });

  release(Response.json({ value: 1 }));
  await pending;
  expect(get(getStore(701)).data).toEqual({ value: 2 });
});

test('retry applies its response when SSE stays quiet and keeps the stale flag', async () => {
  const source = await startStream(702, { value: 0 }, async () => Response.json({ value: 3 }));
  source.emit('int:702', { value: 0 });
  markStale();
  expect(get(getStore(702)).stale).toBe(true);

  await retryIntegration(702);
  const state = get(getStore(702));
  expect(state.data).toEqual({ value: 3 });
  expect(state.error).toBeNull();
  expect(state.stale).toBe(true);
});

test('retry surfaces a disabled integration error instead of succeeding silently', async () => {
  const source = await startStream(703, { value: 0 }, async () =>
    Response.json({ error: 'Integration is disabled' }, { status: 409 }),
  );
  source.emit('int:703', { value: 0 });

  await retryIntegration(703);
  const state = get(getStore(703));
  expect(state.data).toEqual({ value: 0 });
  expect(state.error).toBe('Integration is disabled');
});
