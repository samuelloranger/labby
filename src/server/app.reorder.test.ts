import { expect, test } from 'bun:test';
import { app } from './app';
import { createIntegration, deleteIntegration, getIntegration, listIntegrations } from './db';

test('POST /api/integrations/reorder sets the given order', async () => {
  const tag = '__reorder_api__';
  for (const r of listIntegrations().filter((r) => r.name.startsWith(tag))) deleteIntegration(r.id);
  const a = createIntegration({
    name: `${tag}a`,
    type: 'radarr',
    config: {},
    enabled: true,
    refreshSeconds: null,
  });
  const b = createIntegration({
    name: `${tag}b`,
    type: 'sonarr',
    config: {},
    enabled: true,
    refreshSeconds: null,
  });
  try {
    const res = await app.request('/api/integrations/reorder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: [b.id, a.id] }),
    });
    expect(res.status).toBe(200);
    const ordered = listIntegrations().filter((r) => r.name.startsWith(tag));
    expect(ordered[0].id).toBe(b.id);
  } finally {
    deleteIntegration(a.id);
    deleteIntegration(b.id);
  }
});

test('POST /api/integrations/reorder rejects a non-array body with 400', async () => {
  const res = await app.request('/api/integrations/reorder', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids: 'nope' }),
  });
  expect(res.status).toBe(400);
});

test('mobile-reorder sets a phone-only order and leaves desktop positions alone', async () => {
  const tag = '__mobile_api__';
  for (const r of listIntegrations().filter((r) => r.name.startsWith(tag))) deleteIntegration(r.id);
  const a = createIntegration({
    name: `${tag}a`,
    type: 'radarr',
    config: {},
    enabled: true,
    refreshSeconds: null,
  });
  const b = createIntegration({
    name: `${tag}b`,
    type: 'sonarr',
    config: {},
    enabled: true,
    refreshSeconds: null,
  });
  try {
    const desktopBefore = listIntegrations().map((r) => r.position);
    const res = await app.request('/api/integrations/mobile-reorder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: [b.id, a.id] }),
    });
    expect(res.status).toBe(200);
    expect(getIntegration(b.id)?.mobilePosition).toBeLessThan(
      getIntegration(a.id)?.mobilePosition ?? -1,
    );
    expect(listIntegrations().map((r) => r.position)).toEqual(desktopBefore);
    // The public payload carries the rank so the client can resolve phone order.
    const rows = (await (await app.request('/api/integrations')).json()) as Array<{
      id: number;
      mobilePosition: number | null;
    }>;
    expect(rows.find((r) => r.id === b.id)?.mobilePosition).toBeTypeOf('number');
  } finally {
    await app.request('/api/integrations/mobile-reset', { method: 'POST' });
    deleteIntegration(a.id);
    deleteIntegration(b.id);
  }
});

test('mobile-reorder rejects a non-array body with 400', async () => {
  const res = await app.request('/api/integrations/mobile-reorder', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids: 'nope' }),
  });
  expect(res.status).toBe(400);
});

test('mobile-reset clears custom phone ranks back to following desktop', async () => {
  const tag = '__mobile_reset__';
  for (const r of listIntegrations().filter((r) => r.name.startsWith(tag))) deleteIntegration(r.id);
  const a = createIntegration({
    name: `${tag}a`,
    type: 'radarr',
    config: {},
    enabled: true,
    refreshSeconds: null,
  });
  try {
    await app.request('/api/integrations/mobile-reorder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: [a.id] }),
    });
    expect(getIntegration(a.id)?.mobilePosition).not.toBeNull();
    const res = await app.request('/api/integrations/mobile-reset', { method: 'POST' });
    expect(res.status).toBe(200);
    expect(getIntegration(a.id)?.mobilePosition).toBeNull();
  } finally {
    deleteIntegration(a.id);
  }
});
