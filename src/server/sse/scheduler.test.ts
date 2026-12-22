import { expect, test } from 'bun:test';
import {
  createIntegration,
  deleteIntegration,
  listIntegrations,
  replaceAllIntegrations,
  updateIntegration,
} from '../db';
import { INTEGRATIONS } from '../integrations/registry';
import { hub } from './hub';
import { refreshIntegration, startScheduler } from './scheduler';

test('refreshIntegration does not publish when integration is disabled', async () => {
  for (const row of listIntegrations().filter((r) => r.name === '__test_radarr_disabled__')) {
    deleteIntegration(row.id);
  }

  const row = createIntegration({
    name: '__test_radarr_disabled__',
    type: 'radarr',
    config: {},
    enabled: false,
    refreshSeconds: null,
  });

  try {
    await refreshIntegration(row.id);
    const snapshot = hub.getSnapshot();
    // Should NOT have published anything for a disabled integration
    expect(snapshot.has(`int:${row.id}`)).toBe(false);
  } finally {
    deleteIntegration(row.id);
  }
});

test('refreshIntegration publishes integration result under int:<id>', async () => {
  // Clean up any leftover test row
  for (const row of listIntegrations().filter((r) => r.name === '__test_radarr_scheduler__')) {
    deleteIntegration(row.id);
  }

  // radarr with empty config returns {error:'RADARR_URL not configured'} without hitting network
  const row = createIntegration({
    name: '__test_radarr_scheduler__',
    type: 'radarr',
    config: {},
    enabled: true,
    refreshSeconds: null,
  });

  try {
    await refreshIntegration(row.id);
    const snapshot = hub.getSnapshot();
    const result = snapshot.get(`int:${row.id}`);
    expect(result).toEqual({ error: 'RADARR_URL not configured' });
  } finally {
    deleteIntegration(row.id);
  }
});

// Stand-in for the radarr fetch where every call parks until released by hand
// (deterministic: no timers, no network).
function parkRadarrFetch() {
  const originalFetch = INTEGRATIONS.radarr.fetch;
  const calls: { config: Record<string, unknown>; release: (value: unknown) => void }[] = [];
  INTEGRATIONS.radarr.fetch = (config) =>
    new Promise<unknown>((release) => {
      calls.push({ config, release });
    });
  return {
    calls,
    restore: () => {
      INTEGRATIONS.radarr.fetch = originalFetch;
    },
  };
}

async function waitFor(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !condition(); i++) await Bun.sleep(1);
  expect(condition()).toBe(true);
}

test('a refresh during a run drops the outdated result and fetches once more', async () => {
  const row = createIntegration({
    name: '__test_radarr_rerun__',
    type: 'radarr',
    config: {},
    enabled: true,
    refreshSeconds: null,
  });
  const { calls, restore } = parkRadarrFetch();
  const snapshot = () => hub.getSnapshot().get(`int:${row.id}`) as unknown;

  try {
    const first = refreshIntegration(row.id);
    // Two actions land while the first fetch is in flight: never stacked, and
    // both are served by a single extra run.
    const second = refreshIntegration(row.id);
    const third = refreshIntegration(row.id);
    expect(calls.length).toBe(1);

    calls[0].release({ state: 'before action' });
    await waitFor(() => calls.length === 2);
    expect(snapshot()).toBeUndefined();

    calls[1].release({ state: 'after action' });
    await Promise.all([first, second, third]);
    expect(snapshot()).toEqual({ state: 'after action' });
    expect(calls.length).toBe(2);
  } finally {
    restore();
    deleteIntegration(row.id);
  }
});

test('a config change during a run is fetched with the new config', async () => {
  const input = {
    name: '__test_radarr_reconfig__',
    type: 'radarr',
    config: { url: 'http://old' },
    enabled: true,
    refreshSeconds: null,
  };
  const others = listIntegrations();
  replaceAllIntegrations([]); // startScheduler polls every row; keep only ours
  const row = createIntegration(input);
  const { calls, restore } = parkRadarrFetch();

  try {
    const first = refreshIntegration(row.id);
    updateIntegration(row.id, { ...input, config: { url: 'http://new' } });
    startScheduler();

    calls[0].release({ from: 'old' });
    await waitFor(() => calls.length === 2);
    expect(calls[1].config).toEqual({ url: 'http://new' });
    calls[1].release({ from: 'new' });
    await first;
    expect(hub.getSnapshot().get(`int:${row.id}`) as unknown).toEqual({ from: 'new' });
  } finally {
    restore();
    replaceAllIntegrations([]);
    startScheduler(); // no rows left: clears the timers
    replaceAllIntegrations(others);
  }
});

test('interval ticks are skipped while a fetch is in flight', async () => {
  const others = listIntegrations();
  replaceAllIntegrations([]);
  const row = createIntegration({
    name: '__test_radarr_tick__',
    type: 'radarr',
    config: {},
    enabled: true,
    refreshSeconds: 0.01,
  });
  const { calls, restore } = parkRadarrFetch();

  try {
    startScheduler();
    await Bun.sleep(60); // several 10 ms ticks pass
    expect(calls.length).toBe(1);

    // The skipped ticks did not mark the result outdated: it is published.
    calls[0].release({ items: [] });
    await waitFor(() => hub.getSnapshot().has(`int:${row.id}`));
    await waitFor(() => calls.length === 2); // guard released, ticking again
  } finally {
    restore();
    replaceAllIntegrations([]);
    startScheduler();
    for (const call of calls) call.release({ items: [] });
    replaceAllIntegrations(others);
  }
});

test('a failing fetch still publishes its error and releases the guard', async () => {
  // Clean up any leftover test row
  for (const row of listIntegrations().filter((r) => r.name === '__test_radarr_error__')) {
    deleteIntegration(row.id);
  }

  const row = createIntegration({
    name: '__test_radarr_error__',
    type: 'radarr',
    config: {},
    enabled: true,
    refreshSeconds: null,
  });

  // Rejecting stand-in for the real fetch — no network.
  const originalFetch = INTEGRATIONS.radarr.fetch;
  let calls = 0;
  INTEGRATIONS.radarr.fetch = async () => {
    calls += 1;
    throw new Error(`boom ${calls}`);
  };

  try {
    await refreshIntegration(row.id);
    expect(hub.getSnapshot().get(`int:${row.id}`)).toEqual({ error: 'boom 1' });

    // The guard must not stick on a failed run: fetch is invoked again.
    await refreshIntegration(row.id);
    expect(calls).toBe(2);
    expect(hub.getSnapshot().get(`int:${row.id}`)).toEqual({ error: 'boom 2' });
  } finally {
    INTEGRATIONS.radarr.fetch = originalFetch;
    deleteIntegration(row.id);
  }
});

test('a stored interval past the timer limit does not spin the scheduler', async () => {
  const others = listIntegrations();
  replaceAllIntegrations([]); // startScheduler polls every row; keep only ours
  createIntegration({
    name: '__test_radarr_long_interval__',
    type: 'radarr',
    config: {},
    enabled: true,
    refreshSeconds: 3_000_000,
  });
  const originalFetch = INTEGRATIONS.radarr.fetch;
  let calls = 0;
  INTEGRATIONS.radarr.fetch = async () => {
    calls += 1;
    return { items: [] };
  };

  try {
    startScheduler();
    await Bun.sleep(50);
    expect(calls).toBe(1); // the initial run only
  } finally {
    INTEGRATIONS.radarr.fetch = originalFetch;
    replaceAllIntegrations([]);
    startScheduler(); // no rows left: clears the timer
    replaceAllIntegrations(others);
  }
});
