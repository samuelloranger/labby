import { expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const REPO = path.resolve(import.meta.dir, '../..');
const SECRET = 'super-secret-value';
const KEY_1 = '11'.repeat(32);
const KEY_2 = '22'.repeat(32);

type RunResult = { code: number; out: string; err: string };

function runIsolated(dir: string, script: string, masterKey?: string): RunResult {
  const env: Record<string, string | undefined> = {
    ...process.env,
    LABBY_DB_PATH: path.join(dir, 'labby.db'),
  };
  if (masterKey) env.LABBY_MASTER_KEY = masterKey;
  else delete env.LABBY_MASTER_KEY;
  const run = Bun.spawnSync([process.execPath, '-e', script], {
    cwd: REPO,
    env,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return { code: run.exitCode ?? 1, out: run.stdout.toString(), err: run.stderr.toString() };
}

function resultOf<T>(run: RunResult): T {
  const line = run.out
    .split('\n')
    .reverse()
    .find((l) => l.startsWith('RESULT='));
  if (!line) {
    throw new Error(`No RESULT in child output (exit ${run.code}):\n${run.out}\n${run.err}`);
  }
  return JSON.parse(line.slice('RESULT='.length)) as T;
}

function makeBackup(dir: string, method: 'instance-key' | 'passphrase', masterKey?: string) {
  const passphrase = method === 'passphrase' ? 'restore me anywhere' : undefined;
  const script = `
    const { app } = await import('./src/server/app.ts');
    const { createIntegration } = await import('./src/server/db.ts');
    createIntegration({
      name: 'Synthetic',
      type: 'qbittorrent',
      config: { pass: ${JSON.stringify(SECRET)} },
      enabled: false,
      refreshSeconds: null,
    });
    const res = await app.request('/api/backup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(${JSON.stringify({ method, passphrase })}),
    });
    const body = await res.json();
    console.log('RESULT=' + JSON.stringify({ status: res.status, body }));
    process.exit(0);
  `;
  const run = runIsolated(dir, script, masterKey);
  const result = resultOf<{ status: number; body: { path: string; error?: string } }>(run);
  expect(result.status).toBe(200);
  expect(result.body.error).toBeUndefined();
  return { file: path.resolve(REPO, result.body.path), passphrase };
}

type RestoreOut = {
  status: number;
  data: { error?: string; code?: string; ok?: boolean; method?: string };
  rows: Array<{ id: number; name: string; type: string; config: Record<string, unknown> }>;
  raw: string;
};

function restoreBackup(
  dir: string,
  file: string,
  options: { passphrase?: string; masterKey?: string } = {},
): RestoreOut {
  const script = `
    const { readFileSync } = await import('node:fs');
    const { app } = await import('./src/server/app.ts');
    const { db, listIntegrations } = await import('./src/server/db.ts');
    const backup = JSON.parse(readFileSync(${JSON.stringify(file)}, 'utf8'));
    const body = ${
      options.passphrase !== undefined
        ? `JSON.stringify({ backup, passphrase: ${JSON.stringify(options.passphrase)} })`
        : 'JSON.stringify(backup)'
    };
    const res = await app.request('/api/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    });
    const data = await res.json();
    const rows = listIntegrations().map((r) => ({ id: r.id, name: r.name, type: r.type, config: r.config }));
    const raw = JSON.stringify(db.query('SELECT id, name, type, config FROM integrations ORDER BY id').all());
    console.log('RESULT=' + JSON.stringify({ status: res.status, data, rows, raw }));
    process.exit(0);
  `;
  const run = runIsolated(dir, script, options.masterKey);
  expect(run.code).toBe(0);
  return resultOf<RestoreOut>(run);
}

function tempDir() {
  return mkdtempSync(path.join(tmpdir(), 'labby-backup-enc-'));
}

test('a passphrase backup restores on a fresh install with a different instance key', () => {
  const dirs = [tempDir(), tempDir(), tempDir()];
  try {
    const { file, passphrase } = makeBackup(dirs[0], 'passphrase', KEY_1);
    const rawBackup = readFileSync(file, 'utf8');
    expect(rawBackup).not.toContain(SECRET);
    expect(rawBackup).not.toContain('restore me anywhere');

    const fresh = restoreBackup(dirs[1], file, {
      passphrase,
      masterKey: KEY_2,
    });
    expect(fresh.status).toBe(200);
    expect(fresh.data).toMatchObject({ ok: true, method: 'passphrase' });
    const restored = fresh.rows.find((r) => r.name === 'Synthetic');
    expect(restored?.config.pass).toBe(SECRET);
    expect(fresh.raw).not.toContain(SECRET);

    const wrong = restoreBackup(dirs[2], file, {
      passphrase: 'wrong passphrase',
      masterKey: KEY_2,
    });
    expect(wrong.status).toBe(400);
    expect(wrong.data).toMatchObject({ code: 'invalid_passphrase' });
    expect(wrong.data.error).toContain('Incorrect passphrase');
    expect(wrong.rows.some((r) => r.name === 'Synthetic')).toBe(false);
    expect(wrong.raw).not.toContain(SECRET);
  } finally {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  }
});

test('an instance-key backup restores with the same key and refuses a different or missing one', () => {
  const dirs = [tempDir(), tempDir(), tempDir(), tempDir()];
  try {
    const { file } = makeBackup(dirs[0], 'instance-key', KEY_1);
    expect(readFileSync(file, 'utf8')).not.toContain(SECRET);

    const sameKey = restoreBackup(dirs[1], file, { masterKey: KEY_1 });
    expect(sameKey.status).toBe(200);
    expect(sameKey.data).toMatchObject({ ok: true, method: 'instance-key' });
    expect(sameKey.rows.find((r) => r.name === 'Synthetic')?.config.pass).toBe(SECRET);
    expect(sameKey.raw).not.toContain(SECRET);

    const wrongKey = restoreBackup(dirs[2], file, { masterKey: KEY_2 });
    expect(wrongKey.status).toBe(400);
    expect(wrongKey.data).toMatchObject({ code: 'invalid_instance_key' });
    expect(wrongKey.data.error).toContain('instance key');
    expect(wrongKey.rows.some((r) => r.name === 'Synthetic')).toBe(false);
    expect(wrongKey.raw).not.toContain(SECRET);

    const noKey = restoreBackup(dirs[3], file);
    expect(noKey.status).toBe(400);
    expect(noKey.data).toMatchObject({ code: 'instance_key_missing' });
    expect(noKey.rows.some((r) => r.name === 'Synthetic')).toBe(false);
    expect(existsSync(path.join(dirs[3], 'master.key'))).toBe(false);
  } finally {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  }
});

test('an instance-key backup fails with 500 when no instance key can be created', () => {
  const dir = tempDir();
  try {
    // A dangling master.key symlink makes both existsSync() and the key-file
    // write fail, so key resolution returns null instead of creating a key.
    symlinkSync(path.join(dir, 'missing', 'master.key'), path.join(dir, 'master.key'));
    const script = `
      const { existsSync } = await import('node:fs');
      const { app } = await import('./src/server/app.ts');
      const res = await app.request('/api/backup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ method: 'instance-key' }),
      });
      console.log('RESULT=' + JSON.stringify({
        status: res.status,
        data: await res.json(),
        backupsExist: existsSync(${JSON.stringify(path.join(dir, 'backups'))}),
      }));
      process.exit(0);
    `;
    const run = runIsolated(dir, script);
    expect(run.code).toBe(0);
    const result = resultOf<{
      status: number;
      data: { error?: string };
      backupsExist: boolean;
    }>(run);
    expect(result.status).toBe(500);
    expect(result.data.error).toContain('no instance key is available');
    expect(result.backupsExist).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a plaintext version 1 backup still restores on a fresh install', () => {
  const dir = tempDir();
  try {
    const oldBackup = {
      version: 1,
      exportedAt: '2026-01-01T00:00:00.000Z',
      dashboard: {
        title: 'Plaintext v1',
        theme: {
          default: 'dark',
          layout: 'masonry',
          density: 'compact',
          motion: false,
          glass: true,
        },
      },
      integrations: [
        {
          id: 77,
          name: 'Old Radarr',
          type: 'radarr',
          config: { url: 'http://old.local:7878', apiKey: 'old-plaintext-secret' },
          enabled: false,
          refreshSeconds: 300,
          position: 0,
          mobilePosition: null,
        },
      ],
    };
    const file = path.join(dir, 'old-backup.json');
    writeFileSync(file, JSON.stringify(oldBackup, null, 2));
    const restored = restoreBackup(dir, file);
    expect(restored.status).toBe(200);
    expect(restored.data).toMatchObject({ ok: true, method: 'plaintext' });
    const row = restored.rows.find((r) => r.id === 77);
    expect(row?.name).toBe('Old Radarr');
    expect(row?.config.apiKey).toBe('old-plaintext-secret');
    // A v1 file is plaintext, but once restored the DB encrypts it at rest.
    expect(restored.raw).not.toContain('old-plaintext-secret');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
