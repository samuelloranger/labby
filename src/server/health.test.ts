import { Database } from 'bun:sqlite';
import { afterEach, expect, spyOn, test } from 'bun:test';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { app } from './app';
import { readAuthConfig, withAuth } from './auth';
import { createIntegration, deleteIntegration, getSetting, listIntegrations } from './db';
import { databaseWritable } from './health';
import { INTEGRATIONS } from './integrations/registry';
import * as shell from './shell';
import { schedulerRunning, startScheduler } from './sse/scheduler';

const restores: Array<() => void> = [];
afterEach(() => {
  for (const restore of restores.splice(0)) restore();
});

/** Start the real scheduler with every integration fetch stubbed out. */
function startWithoutNetwork() {
  for (const def of Object.values(INTEGRATIONS)) {
    const original = def.fetch;
    def.fetch = async () => ({ error: 'stubbed' });
    restores.push(() => {
      def.fetch = original;
    });
  }
  startScheduler();
}

function webBuilt(html: string | null) {
  const spy = spyOn(shell, 'readShell').mockResolvedValue(html);
  restores.push(() => spy.mockRestore());
}

function tempDatabase(): { dir: string; file: string } {
  const dir = mkdtempSync(join(tmpdir(), 'labby-health-'));
  const file = join(dir, 'labby.db');
  const db = new Database(file, { create: true });
  db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  db.close();
  return { dir, file };
}

test('healthz is 200 while Labby works, even when every integration reports an error', async () => {
  startWithoutNetwork();
  webBuilt('<html></html>');
  const res = await app.request('/healthz');
  expect(res.status).toBe(200);
  expect(res.headers.get('cache-control')).toBe('no-store');
  const body = await res.json();
  expect(body.ok).toBe(true);
  expect(body.checks).toEqual({ database: true, web: true, scheduler: true });
  expect(getSetting('healthcheck')).toBeNull(); // the probe leaves nothing behind
});

test('healthz is 503 and names the part that fails', async () => {
  startWithoutNetwork();
  webBuilt(null);
  const res = await app.request('/healthz');
  expect(res.status).toBe(503);
  expect((await res.json()).checks).toEqual({ database: true, web: false, scheduler: true });
});

test('healthz needs no login, while its neighbours still do', async () => {
  startWithoutNetwork();
  webBuilt('<html></html>');
  const guarded = withAuth(
    app,
    readAuthConfig({
      LABBY_OIDC_ISSUER: 'https://idp.example.com/',
      LABBY_OIDC_CLIENT_ID: 'labby',
      LABBY_OIDC_CLIENT_SECRET: 'secret',
      LABBY_URL: 'https://labby.example.com',
    }),
  );
  expect((await guarded.request('/healthz')).status).toBe(200);
  expect((await guarded.request('/api/config')).status).toBe(401);
});

test('an enabled integration without a timer means the scheduler is not running', () => {
  startWithoutNetwork();
  expect(schedulerRunning()).toBe(true);
  const row = createIntegration({
    name: '__test_health__',
    type: 'radarr',
    config: {},
    enabled: true,
    refreshSeconds: null,
  });
  try {
    expect(schedulerRunning()).toBe(false);
    startScheduler();
    expect(schedulerRunning()).toBe(true);
  } finally {
    deleteIntegration(row.id);
    startScheduler();
  }
  expect(listIntegrations().some((r) => r.id === row.id)).toBe(false);
});

// Root ignores file permissions, so there is nothing to observe there.
test.skipIf(process.getuid?.() === 0)('a readable but unwritable database is unhealthy', () => {
  const { dir, file } = tempDatabase();
  const db = new Database(file);
  expect(databaseWritable(db)).toBe(true);
  db.close();

  chmodSync(file, 0o444);
  chmodSync(dir, 0o555);
  const readOnly = new Database(file);
  try {
    expect(readOnly.query('SELECT count(*) AS n FROM settings').get()).toEqual({ n: 0 });
    expect(databaseWritable(readOnly)).toBe(false);
    expect(readOnly.inTransaction).toBe(false);
  } finally {
    readOnly.close();
    chmodSync(dir, 0o755);
  }
});

test('a write lock held by another process is busy, not broken', () => {
  const { file } = tempDatabase();
  const other = new Database(file);
  const db = new Database(file);
  other.exec('BEGIN IMMEDIATE');
  try {
    expect(databaseWritable(db)).toBe(true);
  } finally {
    other.exec('ROLLBACK');
    other.close();
  }
  expect(databaseWritable(db)).toBe(true);
  db.close();
});

test('a corrupt database is unhealthy', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'labby-health-')), 'labby.db');
  writeFileSync(file, 'not a database'.repeat(200));
  const db = new Database(file);
  expect(databaseWritable(db)).toBe(false);
  db.close();
});
