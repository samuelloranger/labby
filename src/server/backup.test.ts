import { expect, test } from 'bun:test';
import { readFile, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { app } from './app';
import {
  createIntegration,
  deleteIntegration,
  listIntegrations,
  replaceAllIntegrations,
} from './db';

const TAG = '__test_backup__';

function cleanup() {
  for (const r of listIntegrations().filter((r) => r.name.startsWith(TAG))) deleteIntegration(r.id);
}

test('replaceAllIntegrations wipes then restores rows preserving ids', () => {
  cleanup();
  // snapshot current rows so we can restore the DB after the test
  const original = listIntegrations();
  try {
    const restored = [
      {
        id: 9001,
        name: `${TAG}a`,
        type: 'radarr',
        config: { url: 'http://a' },
        enabled: true,
        refreshSeconds: 60,
      },
      {
        id: 9002,
        name: `${TAG}b`,
        type: 'sonarr',
        config: {},
        enabled: false,
        refreshSeconds: null,
      },
    ];
    replaceAllIntegrations(restored);
    const after = listIntegrations();
    expect(after.length).toBe(2);
    expect(after.find((r) => r.id === 9001)?.name).toBe(`${TAG}a`);
    expect(after.find((r) => r.id === 9001)?.config).toEqual({ url: 'http://a' });
    expect(after.find((r) => r.id === 9002)?.enabled).toBe(false);
  } finally {
    // restore the original integrations table
    replaceAllIntegrations(original);
  }
});

test('POST /api/backup writes complete JSON beside the database', async () => {
  cleanup();
  const integration = createIntegration({
    name: `${TAG}secret`,
    type: 'qbittorrent',
    config: { pass: 'stored-secret' },
    enabled: false,
    refreshSeconds: null,
  });
  let filePath: string | undefined;
  try {
    const res = await app.request('/api/backup', { method: 'POST' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { path: string };
    expect(body.path).toMatch(/backups\/labby-backup-.*\.json$/);
    filePath = path.resolve(body.path);
    const saved = JSON.parse(await readFile(filePath, 'utf8')) as {
      version: number;
      dashboard: unknown;
      integrations: Array<{ id: number; config: Record<string, unknown> }>;
    };
    expect(saved.version).toBe(1);
    expect(saved.dashboard).toBeDefined();
    expect(saved.integrations.find((row) => row.id === integration.id)?.config.pass).toBe(
      'stored-secret',
    );
    expect((await stat(filePath)).mode & 0o777).toBe(0o600);
  } finally {
    if (filePath) await unlink(filePath).catch(() => {});
    deleteIntegration(integration.id);
  }
});

test('GET /api/backup is not an export download', async () => {
  const res = await app.request('/api/backup');
  expect(res.headers.get('Content-Disposition')).toBeNull();
  const body = await res.text().catch(() => '');
  expect(body.trimStart().startsWith('{"version"')).toBe(false);
});

test('POST /api/restore rejects a malformed payload with 400 and leaves the DB intact', async () => {
  const before = listIntegrations().length;
  const res = await app.request('/api/restore', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      version: 1,
      dashboard: { title: 'x', theme: { default: 'not-a-valid-theme' } },
      integrations: [],
    }),
  });
  expect(res.status).toBe(400);
  expect(listIntegrations().length).toBe(before);
});

test('POST /api/restore round-trips a valid backup', async () => {
  const original = {
    version: 1,
    dashboard: JSON.parse(await (await app.request('/api/config')).text()),
    integrations: listIntegrations(),
  };
  try {
    const res = await app.request('/api/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(original),
    });
    expect(res.status).toBe(200);
    expect(listIntegrations().length).toBe(original.integrations.length);
  } finally {
    // ensure DB returns to the original snapshot regardless
    await app.request('/api/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(original),
    });
  }
});

test('POST /api/restore turns an old backup refreshSeconds out of range into the default', async () => {
  const original = {
    version: 1,
    dashboard: JSON.parse(await (await app.request('/api/config')).text()),
    integrations: listIntegrations(),
  };
  const old = {
    ...original,
    integrations: [
      { id: 1, name: 'old', type: 'radarr', config: {}, enabled: false, refreshSeconds: 0 },
      {
        id: 2,
        name: 'long',
        type: 'radarr',
        config: {},
        enabled: false,
        refreshSeconds: 3_000_000,
      },
    ],
  };
  try {
    const res = await app.request('/api/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(old),
    });
    expect(res.status).toBe(200);
    expect(listIntegrations().map((r) => r.refreshSeconds)).toEqual([null, null]);
  } finally {
    await app.request('/api/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(original),
    });
  }
});

test('POST /api/restore round-trips mobile positions and defaults old backups to following desktop', async () => {
  const original = {
    version: 1,
    dashboard: JSON.parse(await (await app.request('/api/config')).text()),
    integrations: listIntegrations(),
  };
  const restore = (body: unknown) =>
    app.request('/api/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  const rows = [
    {
      id: 9101,
      name: `${TAG}mob-a`,
      type: 'radarr',
      config: {},
      enabled: true,
      refreshSeconds: null,
      position: 0,
      mobilePosition: 7,
    },
    {
      id: 9102,
      name: `${TAG}mob-b`,
      type: 'radarr',
      config: {},
      enabled: true,
      refreshSeconds: null,
      position: 1,
    },
  ];
  try {
    const res = await restore({ ...original, integrations: rows });
    expect(res.status).toBe(200);
    const after = listIntegrations();
    expect(after.find((r) => r.id === 9101)?.mobilePosition).toBe(7);
    // Pre-mobile-order backups have no field: restore as "follow desktop".
    expect(after.find((r) => r.id === 9102)?.mobilePosition).toBeNull();
    // And the exported shape carries it back out for the next backup.
    const exported = (await (await app.request('/api/integrations')).json()) as Array<{
      id: number;
      mobilePosition: number | null;
    }>;
    expect(exported.find((r) => r.id === 9101)?.mobilePosition).toBe(7);
  } finally {
    await restore(original);
  }
});

test('POST /api/restore accepts a backup holding the old reelward type', async () => {
  const original = {
    version: 1,
    dashboard: JSON.parse(await (await app.request('/api/config')).text()),
    integrations: listIntegrations(),
  };
  const restore = (body: unknown) =>
    app.request('/api/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  const row = { id: 1, name: 'old', config: {}, enabled: false, refreshSeconds: null };
  try {
    const res = await restore({ ...original, integrations: [{ ...row, type: 'reelward' }] });
    expect(res.status).toBe(200);
    expect(listIntegrations().map((r) => r.type)).toEqual(['rawkoon']);
    // Any other unknown type is still refused.
    const bad = await restore({ ...original, integrations: [{ ...row, type: 'nope' }] });
    expect(bad.status).toBe(400);
  } finally {
    await restore(original);
  }
});
