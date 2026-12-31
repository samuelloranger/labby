import { expect, test } from 'bun:test';
import { randomBytes, scryptSync } from 'node:crypto';
import { readFile, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { app } from './app';
import { RestoreSchema } from './backup';
import {
  createIntegration,
  deleteIntegration,
  listIntegrations,
  replaceAllIntegrations,
} from './db';
import { encryptConfigWithKey, encryptWithKey } from './secrets';

const TAG = '__test_backup__';

function cleanup() {
  for (const r of listIntegrations().filter((r) => r.name.startsWith(TAG))) deleteIntegration(r.id);
}

async function snapshot() {
  return {
    version: 1,
    dashboard: JSON.parse(await (await app.request('/api/config')).text()),
    integrations: listIntegrations(),
  };
}

async function restoreSnapshot(snapshotValue: unknown) {
  await app.request('/api/restore', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(snapshotValue),
  });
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

test('POST /api/backup writes complete encrypted JSON beside the database', async () => {
  cleanup();
  const original = await snapshot();
  const integration = createIntegration({
    name: `${TAG}secret`,
    type: 'qbittorrent',
    config: { pass: 'stored-secret' },
    enabled: false,
    refreshSeconds: null,
  });
  let filePath: string | undefined;
  try {
    const res = await app.request('/api/backup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ method: 'instance-key' }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { path: string; method: string };
    expect(body.method).toBe('instance-key');
    expect(body.path).toMatch(/backups\/labby-backup-.*\.json$/);
    filePath = path.resolve(body.path);
    const raw = await readFile(filePath, 'utf8');
    expect(raw).not.toContain('stored-secret');
    const saved = JSON.parse(raw) as {
      version: number;
      dashboard: unknown;
      encryption: { method: string; keyCheck: string };
      integrations: Array<{ id: number; config: Record<string, unknown> }>;
    };
    expect(saved.version).toBe(2);
    expect(saved.dashboard).toBeDefined();
    expect(saved.encryption.method).toBe('instance-key');
    expect(saved.encryption.keyCheck).toMatch(/^enc:v1:/);
    const pass = saved.integrations.find((row) => row.id === integration.id)?.config.pass;
    expect(typeof pass).toBe('string');
    expect(pass).not.toBe('stored-secret');
    expect(String(pass).startsWith('enc:v1:')).toBe(true);
    expect((await stat(filePath)).mode & 0o777).toBe(0o600);
  } finally {
    if (filePath) await unlink(filePath).catch(() => {});
    await restoreSnapshot(original);
    cleanup();
  }
});

test('POST /api/backup without a body defaults to the instance key', async () => {
  cleanup();
  const original = await snapshot();
  const integration = createIntegration({
    name: `${TAG}default`,
    type: 'radarr',
    config: { apiKey: 'default-secret' },
    enabled: false,
    refreshSeconds: null,
  });
  let filePath: string | undefined;
  try {
    const res = await app.request('/api/backup', { method: 'POST' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { path: string; method: string };
    expect(body.method).toBe('instance-key');
    filePath = path.resolve(body.path);
    const raw = await readFile(filePath, 'utf8');
    expect(raw).not.toContain('default-secret');
    const saved = JSON.parse(raw) as {
      version: number;
      encryption: { method: string };
      integrations: Array<{ id: number; config: Record<string, unknown> }>;
    };
    expect(saved.version).toBe(2);
    expect(saved.encryption.method).toBe('instance-key');
    expect(saved.integrations.find((row) => row.id === integration.id)?.config.apiKey).not.toBe(
      'default-secret',
    );
  } finally {
    if (filePath) await unlink(filePath).catch(() => {});
    await restoreSnapshot(original);
    cleanup();
  }
});

test('passphrase backup contains no readable credential or passphrase and round-trips', async () => {
  cleanup();
  const original = await snapshot();
  const integration = createIntegration({
    name: `${TAG}passphrase`,
    type: 'qbittorrent',
    config: { pass: 'backup-secret-pw' },
    enabled: false,
    refreshSeconds: null,
  });
  let filePath: string | undefined;
  const passphrase = 'correct horse battery staple';
  try {
    const res = await app.request('/api/backup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ method: 'passphrase', passphrase }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { path: string; method: string };
    expect(body.method).toBe('passphrase');
    filePath = path.resolve(body.path);
    const raw = await readFile(filePath, 'utf8');
    expect(raw).not.toContain('backup-secret-pw');
    expect(raw).not.toContain(passphrase);
    const saved = JSON.parse(raw) as {
      version: number;
      encryption: {
        method: string;
        kdf: { name: string; N: number; r: number; p: number };
        salt: string;
        keyCheck: string;
      };
      integrations: Array<{ id: number; config: Record<string, unknown> }>;
    };
    expect(saved.version).toBe(2);
    expect(saved.encryption.method).toBe('passphrase');
    expect(saved.encryption.kdf).toEqual({ name: 'scrypt', N: 131072, r: 8, p: 1 });
    expect(Buffer.from(saved.encryption.salt, 'base64url')).toHaveLength(16);
    expect(saved.encryption.keyCheck).toMatch(/^enc:v1:/);
    const encryptedPass = saved.integrations.find((row) => row.id === integration.id)?.config.pass;
    expect(typeof encryptedPass).toBe('string');
    expect(encryptedPass).not.toBe('backup-secret-pw');
    expect(String(encryptedPass).startsWith('enc:v1:')).toBe(true);

    // Wipe the integration, then prove missing/wrong passphrases change nothing.
    deleteIntegration(integration.id);

    const missing = await app.request('/api/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: raw,
    });
    expect(missing.status).toBe(400);
    expect((await missing.json()) as { code: string }).toMatchObject({
      code: 'passphrase_required',
    });
    expect(listIntegrations().some((r) => r.id === integration.id)).toBe(false);

    const wrong = await app.request('/api/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ backup: saved, passphrase: 'not the passphrase' }),
    });
    expect(wrong.status).toBe(400);
    const wrongBody = (await wrong.json()) as { code: string; error: string };
    expect(wrongBody.code).toBe('invalid_passphrase');
    expect(wrongBody.error).toContain('Incorrect passphrase');
    expect(listIntegrations().some((r) => r.id === integration.id)).toBe(false);

    const ok = await app.request('/api/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ backup: saved, passphrase }),
    });
    expect(ok.status).toBe(200);
    expect((await ok.json()) as { method: string }).toMatchObject({ method: 'passphrase' });
    expect(listIntegrations().find((r) => r.id === integration.id)?.config.pass).toBe(
      'backup-secret-pw',
    );
  } finally {
    if (filePath) await unlink(filePath).catch(() => {});
    await restoreSnapshot(original);
    cleanup();
  }
});

test('a version 2 backup made with the old N=16384 scrypt cost still restores', async () => {
  cleanup();
  const original = await snapshot();
  const passphrase = 'legacy passphrase';
  const salt = randomBytes(16);
  const kdf = { name: 'scrypt' as const, N: 16384, r: 8, p: 1 };
  const key = scryptSync(passphrase, salt, 32, {
    N: kdf.N,
    r: kdf.r,
    p: kdf.p,
    maxmem: 256 * kdf.N * kdf.r,
  });
  const integration = createIntegration({
    name: `${TAG}legacy`,
    type: 'qbittorrent',
    config: { pass: 'legacy-secret' },
    enabled: false,
    refreshSeconds: null,
  });
  try {
    deleteIntegration(integration.id);
    const oldBackup = {
      version: 2,
      exportedAt: '2026-01-01T00:00:00.000Z',
      encryption: {
        method: 'passphrase',
        kdf,
        salt: salt.toString('base64url'),
        keyCheck: encryptWithKey(key, 'labby-backup-v2'),
      },
      dashboard: original.dashboard,
      integrations: [
        {
          id: integration.id,
          name: integration.name,
          type: integration.type,
          config: encryptConfigWithKey(integration.type, integration.config, key),
          enabled: integration.enabled,
          refreshSeconds: integration.refreshSeconds,
          position: integration.position,
          mobilePosition: integration.mobilePosition,
        },
      ],
    };
    const res = await app.request('/api/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ backup: oldBackup, passphrase }),
    });
    expect(res.status).toBe(200);
    expect((await res.json()) as { ok: boolean; method: string }).toMatchObject({
      ok: true,
      method: 'passphrase',
    });
    expect(listIntegrations().find((r) => r.id === integration.id)?.config.pass).toBe(
      'legacy-secret',
    );
  } finally {
    await restoreSnapshot(original);
    cleanup();
  }
});

test('version 2 restore schema accepts bounded scrypt params and rejects unsafe ones', () => {
  const base = {
    version: 2 as const,
    encryption: {
      method: 'passphrase' as const,
      kdf: { name: 'scrypt' as const, N: 131072, r: 8, p: 1 },
      salt: 'AAAAAAAAAAAAAAAAAAAAAA',
      keyCheck: 'enc:v1:test',
    },
    dashboard: null,
    integrations: [],
  };
  expect(RestoreSchema.safeParse(base).success).toBe(true);
  expect(
    RestoreSchema.safeParse({
      ...base,
      encryption: { ...base.encryption, kdf: { name: 'scrypt', N: 16384, r: 8, p: 1 } },
    }).success,
  ).toBe(true);
  expect(
    RestoreSchema.safeParse({
      ...base,
      encryption: { ...base.encryption, kdf: { name: 'scrypt', N: 262144, r: 8, p: 1 } },
    }).success,
  ).toBe(true);

  const unsafe = [
    { N: 8192, r: 8, p: 1 }, // below the minimum cost
    { N: 17000, r: 8, p: 1 }, // not a power of two
    { N: 2 ** 21, r: 1, p: 1 }, // above the maximum N
    { N: 131072, r: 0, p: 1 },
    { N: 131072, r: 17, p: 1 },
    { N: 131072, r: 8, p: 0 },
    { N: 131072, r: 8, p: 5 },
    { N: 65536, r: 1, p: 1 }, // N must stay below 2^(16*r)
    { N: 262144, r: 16, p: 1 }, // memory cost above the cap
    { N: 262144, r: 8, p: 4 }, // work cost above the cap
  ];
  for (const kdf of unsafe) {
    expect(
      RestoreSchema.safeParse({
        ...base,
        encryption: { ...base.encryption, kdf: { name: 'scrypt', ...kdf } },
      }).success,
    ).toBe(false);
  }
});

test('instance-key backup round-trips with the same key and stays encrypted at rest', async () => {
  cleanup();
  const original = await snapshot();
  const integration = createIntegration({
    name: `${TAG}instance`,
    type: 'radarr',
    config: { url: 'http://radarr.local:7878', apiKey: 'instance-secret-key' },
    enabled: false,
    refreshSeconds: null,
  });
  let filePath: string | undefined;
  try {
    const res = await app.request('/api/backup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ method: 'instance-key' }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { path: string };
    filePath = path.resolve(body.path);
    const raw = await readFile(filePath, 'utf8');
    expect(raw).not.toContain('instance-secret-key');
    const saved = JSON.parse(raw) as { version: number; encryption: { method: string } };
    expect(saved.version).toBe(2);
    expect(saved.encryption.method).toBe('instance-key');

    deleteIntegration(integration.id);
    const restored = await app.request('/api/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: raw,
    });
    expect(restored.status).toBe(200);
    expect((await restored.json()) as { method: string }).toMatchObject({ method: 'instance-key' });
    const row = listIntegrations().find((r) => r.id === integration.id);
    expect(row?.config.url).toBe('http://radarr.local:7878');
    expect(row?.config.apiKey).toBe('instance-secret-key');
  } finally {
    if (filePath) await unlink(filePath).catch(() => {});
    await restoreSnapshot(original);
    cleanup();
  }
});

test('a tampered encrypted secret fails restore and changes nothing', async () => {
  cleanup();
  const original = await snapshot();
  const integration = createIntegration({
    name: `${TAG}tamper`,
    type: 'radarr',
    config: { apiKey: 'original-secret' },
    enabled: false,
    refreshSeconds: null,
  });
  let filePath: string | undefined;
  try {
    const res = await app.request('/api/backup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ method: 'passphrase', passphrase: 'tamper passphrase' }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { path: string };
    filePath = path.resolve(body.path);
    const saved = JSON.parse(await readFile(filePath, 'utf8')) as {
      integrations: Array<{ id: number; config: Record<string, unknown> }>;
    };
    const row = saved.integrations.find((r) => r.id === integration.id);
    if (row) {
      const parts = String(row.config.apiKey).split(':');
      const cipher = parts.at(-1) ?? '';
      parts[parts.length - 1] = `${cipher.startsWith('A') ? 'B' : 'A'}${cipher.slice(1)}`;
      row.config.apiKey = parts.join(':');
    }
    const before = listIntegrations();
    const tampered = await app.request('/api/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ backup: saved, passphrase: 'tamper passphrase' }),
    });
    expect(tampered.status).toBe(400);
    expect((await tampered.json()) as { code: string }).toMatchObject({ code: 'decrypt_failed' });
    expect(listIntegrations()).toEqual(before);
  } finally {
    if (filePath) await unlink(filePath).catch(() => {});
    await restoreSnapshot(original);
    cleanup();
  }
});

test('a v2 backup with a plaintext credential is rejected as malformed and changes nothing', async () => {
  cleanup();
  const original = await snapshot();
  const integration = createIntegration({
    name: `${TAG}malformed`,
    type: 'radarr',
    config: { apiKey: 'plaintext-in-v2' },
    enabled: false,
    refreshSeconds: null,
  });
  let filePath: string | undefined;
  try {
    const res = await app.request('/api/backup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ method: 'instance-key' }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { path: string };
    filePath = path.resolve(body.path);
    const saved = JSON.parse(await readFile(filePath, 'utf8')) as {
      integrations: Array<{ id: number; config: Record<string, unknown> }>;
    };
    const row = saved.integrations.find((r) => r.id === integration.id);
    if (!row) throw new Error('exported integration row missing');
    row.config.apiKey = 'plaintext-in-v2';
    deleteIntegration(integration.id);
    const before = listIntegrations();
    const restored = await app.request('/api/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(saved),
    });
    expect(restored.status).toBe(400);
    expect((await restored.json()) as { code: string; error: string }).toMatchObject({
      code: 'malformed_backup',
    });
    expect(listIntegrations().some((r) => r.id === integration.id)).toBe(false);
    expect(listIntegrations()).toEqual(before);
  } finally {
    if (filePath) await unlink(filePath).catch(() => {});
    await restoreSnapshot(original);
    cleanup();
  }
});

test('POST /api/backup rejects invalid methods and a missing passphrase', async () => {
  cleanup();
  const badMethod = await app.request('/api/backup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ method: 'plaintext' }),
  });
  expect(badMethod.status).toBe(400);

  const noPassphrase = await app.request('/api/backup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ method: 'passphrase', passphrase: '   ' }),
  });
  expect(noPassphrase.status).toBe(400);
  expect((await noPassphrase.json()) as { error: string }).toMatchObject({
    error: 'Enter a passphrase to encrypt this backup.',
  });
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
  expect((await res.json()) as { error: string }).toEqual({
    error: "This file isn't a Labby backup (invalid or incomplete backup)",
  });
  expect(listIntegrations().length).toBe(before);
});

test('POST /api/restore answers plain messages for files that are not backups', async () => {
  const before = listIntegrations();
  const errorOf = async (body: string) => {
    const res = await app.request('/api/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    });
    expect(res.status).toBe(400);
    return ((await res.json()) as { error: string }).error;
  };

  // A truncated export: a valid prefix cut off mid-JSON.
  expect(await errorOf('{"version": 1, "dashboard":')).toBe(
    "This file isn't a Labby backup (not valid JSON)",
  );
  expect(await errorOf('null')).toBe("This file isn't a Labby backup (expected a JSON object)");
  expect(await errorOf(JSON.stringify({ dashboard: null, integrations: [] }))).toBe(
    "This file isn't a Labby backup (missing or unknown version)",
  );
  expect(await errorOf(JSON.stringify({ version: 3, dashboard: null, integrations: [] }))).toBe(
    "This file isn't a Labby backup (missing or unknown version)",
  );
  expect(listIntegrations()).toEqual(before);
});

test('POST /api/restore round-trips a valid version 1 plaintext backup', async () => {
  const original = await snapshot();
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
    await restoreSnapshot(original);
  }
});

test('POST /api/restore turns an old backup refreshSeconds out of range into the default', async () => {
  const original = await snapshot();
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
    await restoreSnapshot(original);
  }
});

test('POST /api/restore round-trips mobile positions and defaults old backups to following desktop', async () => {
  const original = await snapshot();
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
    await restoreSnapshot(original);
  }
});

test('POST /api/restore accepts a backup holding the old reelward type', async () => {
  const original = await snapshot();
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
    await restoreSnapshot(original);
  }
});
