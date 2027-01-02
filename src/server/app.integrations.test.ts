import { expect, test } from 'bun:test';
import { app } from './app';
import { createIntegration, deleteIntegration, listIntegrations } from './db';

const TEST_NAME = '__test_app_integration__';

test('C411 avatar route validates the integration and proxies only its account image', async () => {
  expect((await app.request('/api/integrations/999999/c411-avatar')).status).toBe(404);
  const row = createIntegration({
    name: '__test_c411_avatar__',
    type: 'c411',
    config: { apiToken: 'route-avatar-secret' },
    enabled: false,
    refreshSeconds: 300,
  });
  const originalFetch = globalThis.fetch;
  const image = new Uint8Array([1, 2, 3]);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer route-avatar-secret');
    if (String(input).endsWith('/api/user/profile')) {
      return Response.json({
        username: 'member',
        avatarUrl: '/uploads/avatars/member.webp',
        level: { level: 71, xpIntoLevel: 3, xpToNextLevel: 982 },
        zen: { balance: 0 },
        class: null,
        team: null,
        transfer: {
          uploaded: { actual: 0, credit: 0, total: 0 },
          downloaded: { actual: 0, credit: 0, total: 0 },
        },
        download: { allowed: true, blockedReason: null },
        freeleech: { active: false, sources: [] },
      });
    }
    expect(String(input)).toBe('https://c411.org/uploads/avatars/member.webp');
    return new Response(image, { headers: { 'Content-Type': 'image/webp' } });
  }) as typeof fetch;
  try {
    const res = await app.request(`/api/integrations/${row.id}/c411-avatar?url=https://other.test`);
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('image/webp');
    expect(res.headers.get('Cache-Control')).toBe('private, max-age=300');
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(res.headers.get('Authorization')).toBeNull();
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(image);
  } finally {
    globalThis.fetch = originalFetch;
    deleteIntegration(row.id);
  }
});

function cleanup() {
  for (const row of listIntegrations().filter((r) => r.name === TEST_NAME)) {
    deleteIntegration(row.id);
  }
}

test('GET /api/integrations/types returns metadata without fetch', async () => {
  const res = await app.request('/api/integrations/types');
  expect(res.status).toBe(200);
  const body = (await res.json()) as any[];
  expect(body.length).toBe(23);
  for (const item of body) {
    expect(item).toHaveProperty('type');
    expect(item).toHaveProperty('label');
    expect(item).toHaveProperty('fields');
    expect(item).not.toHaveProperty('fetch');
  }
});

test('POST /api/integrations creates a row; GET /api/integrations includes it', async () => {
  cleanup();
  let id: number | undefined;
  try {
    const createRes = await app.request('/api/integrations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: TEST_NAME, type: 'radarr', config: {}, enabled: true }),
    });
    expect(createRes.status).toBe(200);
    const row = (await createRes.json()) as any;
    expect(row.id).toBeGreaterThan(0);
    expect(row.name).toBe(TEST_NAME);
    id = row.id;

    const listRes = await app.request('/api/integrations');
    expect(listRes.status).toBe(200);
    const list = (await listRes.json()) as any[];
    expect(list.some((r: any) => r.id === id)).toBe(true);
  } finally {
    if (id !== undefined) deleteIntegration(id);
  }
});

test('integration responses redact secrets and blank updates preserve them', async () => {
  cleanup();
  let id: number | undefined;
  try {
    const createRes = await app.request('/api/integrations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: TEST_NAME,
        type: 'qbittorrent',
        config: { url: 'http://qbit', user: 'sam', pass: 'stored-secret' },
        enabled: true,
      }),
    });
    expect(createRes.status).toBe(200);
    const created = (await createRes.json()) as any;
    id = created.id;
    expect(created.config).not.toHaveProperty('pass');

    const list = (await (await app.request('/api/integrations')).json()) as any[];
    expect(list.find((row) => row.id === id)?.config).not.toHaveProperty('pass');

    const updateRes = await app.request(`/api/integrations/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: TEST_NAME,
        type: 'qbittorrent',
        config: { url: 'http://qbit', user: 'sam', pass: '' },
        enabled: true,
      }),
    });
    expect(updateRes.status).toBe(200);
    expect((await updateRes.json()).config).not.toHaveProperty('pass');
    expect(listIntegrations().find((row) => row.id === id)?.config.pass).toBe('stored-secret');
  } finally {
    if (id !== undefined) deleteIntegration(id);
  }
});

test('GET /api/integrations/:id/data for radarr with empty config returns error (no network)', async () => {
  cleanup();
  let id: number | undefined;
  try {
    const createRes = await app.request('/api/integrations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: TEST_NAME, type: 'radarr', config: {}, enabled: true }),
    });
    const row = (await createRes.json()) as any;
    id = row.id;

    const dataRes = await app.request(`/api/integrations/${id}/data`);
    expect(dataRes.status).toBe(200);
    const data = (await dataRes.json()) as any;
    expect(data).toHaveProperty('error');
  } finally {
    if (id !== undefined) deleteIntegration(id);
  }
});

test('POST /api/integrations/:id/refresh polls now and returns the published payload', async () => {
  cleanup();
  let id: number | undefined;
  try {
    const createRes = await app.request('/api/integrations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: TEST_NAME, type: 'radarr', config: {}, enabled: true }),
    });
    const row = (await createRes.json()) as any;
    id = row.id;

    const res = await app.request(`/api/integrations/${id}/refresh`, { method: 'POST' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ error: 'RADARR_URL not configured' });
    expect((await app.request('/api/integrations/999999/refresh', { method: 'POST' })).status).toBe(
      404,
    );
  } finally {
    if (id !== undefined) deleteIntegration(id);
  }
});

test('POST /api/integrations/:id/refresh refuses a disabled integration', async () => {
  cleanup();
  let id: number | undefined;
  try {
    const createRes = await app.request('/api/integrations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: TEST_NAME, type: 'radarr', config: {}, enabled: true }),
    });
    const row = (await createRes.json()) as any;
    id = row.id;
    await app.request(`/api/integrations/${id}/refresh`, { method: 'POST' });

    const disableRes = await app.request(`/api/integrations/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: TEST_NAME, type: 'radarr', config: {}, enabled: false }),
    });
    expect(disableRes.status).toBe(200);

    const res = await app.request(`/api/integrations/${id}/refresh`, { method: 'POST' });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'Integration is disabled' });
  } finally {
    if (id !== undefined) deleteIntegration(id);
  }
});

test('POST /api/integrations/:id/action/:action with unknown action returns 400', async () => {
  cleanup();
  let id: number | undefined;
  try {
    const createRes = await app.request('/api/integrations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: TEST_NAME, type: 'radarr', config: {}, enabled: true }),
    });
    const row = (await createRes.json()) as any;
    id = row.id;

    const actionRes = await app.request(`/api/integrations/${id}/action/nonexistent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ args: [] }),
    });
    expect(actionRes.status).toBe(400);
  } finally {
    if (id !== undefined) deleteIntegration(id);
  }
});

test('POST /api/integrations without name returns 400', async () => {
  const res = await app.request('/api/integrations', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'radarr', config: {}, enabled: true }),
  });
  expect(res.status).toBe(400);
  const body = (await res.json()) as any;
  expect(body).toHaveProperty('error');
});

test('POST /api/integrations without type returns 400', async () => {
  const res = await app.request('/api/integrations', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: TEST_NAME, config: {}, enabled: true }),
  });
  expect(res.status).toBe(400);
  const body = (await res.json()) as any;
  expect(body).toHaveProperty('error');
});

test('validation failures name the offending field', async () => {
  const noName = await post('/api/integrations', { type: 'radarr', config: {}, enabled: true });
  expect(noName.status).toBe(400);
  expect(((await noName.json()) as any).field).toBe('name');

  const badRefresh = await post('/api/integrations', {
    name: TEST_NAME,
    type: 'radarr',
    config: {},
    enabled: true,
    refreshSeconds: 0,
  });
  expect(badRefresh.status).toBe(400);
  const body = (await badRefresh.json()) as any;
  expect(body.field).toBe('refreshSeconds');
  expect(body.error).toContain('Refresh');
});

test('duplicate integration name returns 409 on the name field, not a 500', async () => {
  cleanup();
  const base = { name: TEST_NAME, type: 'radarr', config: {}, enabled: true };
  const created = await post('/api/integrations', base);
  expect(created.status).toBe(200);
  const { id } = (await created.json()) as any;
  let otherId: number | undefined;
  try {
    const dup = await post('/api/integrations', base);
    expect(dup.status).toBe(409);
    const dupBody = (await dup.json()) as any;
    expect(dupBody.field).toBe('name');
    expect(dupBody.error).toContain('already exists');
    expect(listIntegrations().filter((r) => r.name === TEST_NAME)).toHaveLength(1);

    // Renaming another row onto the taken name conflicts the same way…
    const other = await post('/api/integrations', { ...base, name: `${TEST_NAME}_other` });
    expect(other.status).toBe(200);
    otherId = ((await other.json()) as any).id;
    const rename = await post(`/api/integrations/${otherId}`, base, 'PUT');
    expect(rename.status).toBe(409);
    expect(((await rename.json()) as any).field).toBe('name');

    // …while keeping a row's own name on update is fine.
    const keep = await post(`/api/integrations/${id}`, { ...base, refreshSeconds: 45 }, 'PUT');
    expect(keep.status).toBe(200);
  } finally {
    if (otherId !== undefined) deleteIntegration(otherId);
    deleteIntegration(id);
  }
});

test('PUT updates name; DELETE removes it from list', async () => {
  cleanup();
  let id: number | undefined;
  try {
    const createRes = await app.request('/api/integrations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: TEST_NAME, type: 'radarr', config: {}, enabled: true }),
    });
    const row = (await createRes.json()) as any;
    id = row.id;

    const putRes = await app.request(`/api/integrations/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: `${TEST_NAME}_updated`,
        type: 'radarr',
        config: {},
        enabled: true,
      }),
    });
    expect(putRes.status).toBe(200);
    const updated = (await putRes.json()) as any;
    expect(updated.name).toBe(`${TEST_NAME}_updated`);

    const delRes = await app.request(`/api/integrations/${id}`, { method: 'DELETE' });
    expect(delRes.status).toBe(200);
    id = undefined; // deleted

    const listRes = await app.request('/api/integrations');
    const list = (await listRes.json()) as any[];
    expect(list.some((r: any) => r.name === `${TEST_NAME}_updated`)).toBe(false);
  } finally {
    if (id !== undefined) deleteIntegration(id);
    cleanup();
  }
});

test('C411 tokens are redacted and preserved when editing settings', async () => {
  const name = '__test_c411_secrets__';
  let id: number | undefined;
  try {
    const res = await app.request('/api/integrations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name,
        type: 'c411',
        config: { apiToken: 'private-token' },
        enabled: false,
      }),
    });
    expect(res.status).toBe(200);
    const row = await res.json();
    id = row.id;
    expect(row.config).not.toHaveProperty('apiToken');
    const list = await (await app.request('/api/integrations')).json();
    expect(list.find((r: any) => r.id === id).config).not.toHaveProperty('apiToken');
    const update = await app.request(`/api/integrations/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, type: 'c411', config: { apiToken: '' }, enabled: false }),
    });
    expect(update.status).toBe(200);
    expect((await update.json()).config).not.toHaveProperty('apiToken');
    expect(listIntegrations().find((r) => r.id === id)?.config.apiToken).toBe('private-token');
  } finally {
    if (id !== undefined) deleteIntegration(id);
  }
});

const post = (path: string, body: unknown, method = 'POST') =>
  app.request(path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

test('docker action and logs routes reject unsafe container ids before any fetch', async () => {
  const row = createIntegration({
    name: '__test_docker_ids__',
    type: 'docker',
    config: { roHost: 'http://ro.test', rwHost: 'http://rw.test' },
    enabled: false,
    refreshSeconds: 60,
  });
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async (_input: RequestInfo | URL) => {
    calls++;
    return new Response('', { status: 204 });
  }) as typeof fetch;
  try {
    const bad = ['../../volumes/prune?', 'a/b', '..', '', 'a b', 5, null, ['x']];
    for (const id of bad) {
      const res = await post(`/api/integrations/${row.id}/action/start`, { args: [id] });
      expect(res.status).toBe(400);
    }
    for (const id of ['..%2F..%2Fvolumes%2Fprune%3F', '..%2Fx', 'a%20b']) {
      const res = await app.request(`/api/integrations/${row.id}/logs/${id}`);
      expect(res.status).toBe(400);
    }
    for (const tail of ['0', '-1', 'abc', '1.5', '999999']) {
      const res = await app.request(`/api/integrations/${row.id}/logs/abc123?tail=${tail}`);
      expect(res.status).toBe(400);
    }
    expect(
      (await post(`/api/integrations/${row.id}/action/logs`, { args: ['abc', '1&x=y'] })).status,
    ).toBe(400);
    expect(calls).toBe(0);

    // A valid id still reaches Docker, percent-encoded.
    expect(
      (await post(`/api/integrations/${row.id}/action/start`, { args: ['my_app-1.x'] })).status,
    ).toBe(200);
    expect(calls).toBeGreaterThan(0);
  } finally {
    globalThis.fetch = originalFetch;
    deleteIntegration(row.id);
  }
});

test('action route rejects non-array args', async () => {
  const row = createIntegration({
    name: '__test_bad_args__',
    type: 'docker',
    config: {},
    enabled: false,
    refreshSeconds: 60,
  });
  try {
    for (const args of ['abc', { 0: 'x' }, 7]) {
      const res = await post(`/api/integrations/${row.id}/action/start`, { args });
      expect(res.status).toBe(400);
    }
  } finally {
    deleteIntegration(row.id);
  }
});

test('POST /api/integrations/homeassistant/entities lists devices for new and existing rows', async () => {
  const originalFetch = globalThis.fetch;
  const seenAuth: Array<string | null> = [];
  const seenUrls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    seenUrls.push(String(input));
    seenAuth.push(new Headers(init?.headers).get('Authorization'));
    return Response.json([
      {
        entity_id: 'sensor.temperature',
        state: '21.4',
        attributes: {
          friendly_name: 'Température',
          unit_of_measurement: '°C',
          device_class: 'temperature',
        },
      },
      { entity_id: 'light.salon', state: 'on', attributes: { friendly_name: 'Salon' } },
    ]);
  }) as typeof fetch;

  const row = createIntegration({
    name: '__test_ha_picker__',
    type: 'homeassistant',
    config: { url: 'http://ha.test:8123', token: 'stored-secret-token', entities: ['light.salon'] },
    enabled: false,
    refreshSeconds: 20,
  });
  const other = createIntegration({
    name: '__test_ha_picker_other__',
    type: 'monitor',
    config: { sites: [] },
    enabled: false,
    refreshSeconds: 30,
  });

  const postEntities = (body: unknown) =>
    app.request('/api/integrations/homeassistant/entities', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

  try {
    // New integration: url + token from the request body.
    const fresh = await postEntities({ url: 'http://ha.test:8123/', token: 'picker-token' });
    expect(fresh.status).toBe(200);
    const freshBody = (await fresh.json()) as any;
    expect(freshBody.count).toBe(2);
    expect(freshBody.entities.map((e: any) => e.entityId)).toEqual([
      'light.salon',
      'sensor.temperature',
    ]);
    expect(seenAuth).toEqual(['Bearer picker-token']);
    expect(JSON.stringify(freshBody)).not.toContain('picker-token');

    // Edit existing row: no token in the body — the stored token is used
    // server-side and never returned.
    seenAuth.length = 0;
    seenUrls.length = 0;
    const edit = await postEntities({ id: row.id });
    expect(edit.status).toBe(200);
    const editBody = (await edit.json()) as any;
    expect(seenAuth).toEqual(['Bearer stored-secret-token']);
    expect(JSON.stringify(editBody)).not.toContain('stored-secret-token');

    // Changed URL + typed token: the typed pair is used, never the stored one.
    seenAuth.length = 0;
    seenUrls.length = 0;
    const moved = await postEntities({
      id: row.id,
      url: 'http://ha-new.test:8123',
      token: 'typed-token',
    });
    expect(moved.status).toBe(200);
    expect(seenUrls).toEqual(['http://ha-new.test:8123/api/states']);
    expect(seenAuth).toEqual(['Bearer typed-token']);

    // Changed URL + blank token: the stored token must not follow the new URL,
    // so nothing is sent upstream and the message says what to do.
    seenUrls.length = 0;
    const redirected = await postEntities({ id: row.id, url: 'http://evil.test:8123', token: ' ' });
    expect(redirected.status).toBe(400);
    expect(((await redirected.json()) as any).error).toBe(
      'The URL changed. Enter a token to load devices from the new URL.',
    );
    expect(seenUrls).toEqual([]);

    // Blank token + the stored URL retyped with a trailing slash still loads.
    seenAuth.length = 0;
    const unchanged = await postEntities({ id: row.id, url: ' http://ha.test:8123/ ' });
    expect(unchanged.status).toBe(200);
    expect(seenUrls).toEqual(['http://ha.test:8123/api/states']);
    expect(seenAuth).toEqual(['Bearer stored-secret-token']);

    // Unknown id and wrong-type row are both 404.
    expect((await postEntities({ id: 999999 })).status).toBe(404);
    expect((await postEntities({ id: other.id })).status).toBe(404);

    // Invalid URL (no id) is a 400 before any upstream call.
    expect((await postEntities({ url: 'ftp://ha.test', token: 'picker-token' })).status).toBe(400);
  } finally {
    globalThis.fetch = originalFetch;
    deleteIntegration(row.id);
    deleteIntegration(other.id);
  }
});

test('POST /api/integrations/homeassistant/entities surfaces upstream token rejection as 502', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response('Unauthorized', { status: 401 })) as unknown as typeof fetch;
  try {
    const res = await app.request('/api/integrations/homeassistant/entities', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'http://ha.test:8123', token: 'picker-token' }),
    });
    expect(res.status).toBe(502);
    const body = (await res.json()) as any;
    expect(body.error).toBe('Home Assistant rejected the token (401)');
    expect(JSON.stringify(body)).not.toContain('picker-token');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Home Assistant actions route through the service call and refresh', async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; method?: string; body?: string }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({
      url: String(input),
      method: init?.method,
      body: init?.body as string | undefined,
    });
    if (String(input).includes('/api/services/')) return Response.json([]);
    return Response.json({
      entity_id: 'light.salon',
      state: 'on',
      attributes: { friendly_name: 'Salon' },
    });
  }) as typeof fetch;

  const row = createIntegration({
    name: '__test_ha_action__',
    type: 'homeassistant',
    config: { url: 'http://ha.test:8123', token: 'stored-secret-token', entities: ['light.salon'] },
    enabled: false,
    refreshSeconds: 20,
  });
  const postAction = (action: string, args: unknown[]) =>
    app.request(`/api/integrations/${row.id}/action/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ args }),
    });

  try {
    const ok = await postAction('turn_on', ['light.salon']);
    expect(ok.status).toBe(200);
    expect(
      calls.some(
        (c) => c.url === 'http://ha.test:8123/api/services/light/turn_on' && c.method === 'POST',
      ),
    ).toBe(true);
    expect(calls.find((c) => c.url.includes('/api/services/'))?.body).toBe(
      JSON.stringify({ entity_id: 'light.salon' }),
    );

    // Disallowed domain: client error surfaces as 502 from the route.
    const denied = await postAction('turn_on', ['sensor.temperature']);
    expect(denied.status).toBe(502);
    expect(((await denied.json()) as any).error).toContain('not supported for sensor');

    // Unknown action name is refused by the route itself.
    expect((await postAction('explode', ['light.salon'])).status).toBe(400);
  } finally {
    globalThis.fetch = originalFetch;
    deleteIntegration(row.id);
  }
});

test('integration create/update/restore reject bad refreshSeconds, types and malformed JSON', async () => {
  cleanup();
  const base = { name: TEST_NAME, type: 'radarr', config: {}, enabled: true };
  for (const refreshSeconds of [0, -5, 1.5, 2_147_484, '5', true]) {
    expect((await post('/api/integrations', { ...base, refreshSeconds })).status).toBe(400);
  }
  expect((await post('/api/integrations', { ...base, type: 'nope' })).status).toBe(400);
  expect((await post('/api/integrations', { ...base, config: 'x' })).status).toBe(400);
  expect((await post('/api/integrations', '{not json')).status).toBe(400);
  expect(listIntegrations().filter((r) => r.name === TEST_NAME)).toHaveLength(0);

  const ok = await post('/api/integrations', { ...base, refreshSeconds: 2_147_483 }); // the maximum
  expect(ok.status).toBe(200);
  const { id } = (await ok.json()) as any;
  try {
    expect(
      (await post(`/api/integrations/${id}`, { ...base, refreshSeconds: 0 }, 'PUT')).status,
    ).toBe(400);
    expect((await post(`/api/integrations/${id}`, '{', 'PUT')).status).toBe(400);
    const restore = {
      version: 1,
      dashboard: null,
      integrations: [
        { id: 1, name: 'x', type: 'radarr', config: {}, enabled: true, refreshSeconds: 1.5 },
      ],
    };
    expect((await post('/api/restore', restore)).status).toBe(400);
  } finally {
    deleteIntegration(id);
  }
});

test('a stored secret never follows an edited URL', async () => {
  cleanup();
  let id: number | undefined;
  const send = (method: string, path: string, config: Record<string, unknown>) =>
    app.request(path, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: TEST_NAME, type: 'qbittorrent', config, enabled: true }),
    });
  const stored = () => listIntegrations().find((row) => row.id === id)?.config;
  try {
    const created = await send('POST', '/api/integrations', {
      url: 'http://qbit:8080',
      user: 'sam',
      pass: 'stored-secret',
    });
    id = ((await created.json()) as any).id;
    const edit = (config: Record<string, unknown>) =>
      send('PUT', `/api/integrations/${id}`, config);

    for (const url of ['http://elsewhere:8080', '']) {
      const refused = await edit({ url, user: 'sam', pass: '' });
      expect(refused.status).toBe(400);
      expect(await refused.json()).toEqual({
        error: 'The URL changed, so enter the Password again.',
        field: 'pass',
      });
      expect(stored()).toMatchObject({ url: 'http://qbit:8080', pass: 'stored-secret' });
    }

    expect((await edit({ url: 'http://qbit:8080/', user: 'sam', pass: '' })).status).toBe(200);
    expect(stored()?.pass).toBe('stored-secret');

    const moved = await edit({ url: 'http://elsewhere:8080', user: 'sam', pass: 'new-secret' });
    expect(moved.status).toBe(200);
    expect(stored()).toMatchObject({ url: 'http://elsewhere:8080', pass: 'new-secret' });
  } finally {
    if (id !== undefined) deleteIntegration(id);
  }
});
