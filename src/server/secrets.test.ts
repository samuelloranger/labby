import { expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  decryptConfig,
  decryptWithKey,
  encryptConfig,
  encryptWithKey,
  resetMasterKeyForTests,
} from './secrets';

// Fixed master key for this file. Nothing above resolves the key at import time
// (resolution is lazy), so this assignment wins for every call below.
const TEST_KEY_HEX = 'ab'.repeat(32);
process.env.LABBY_MASTER_KEY = TEST_KEY_HEX;

test('encryptWithKey/decryptWithKey round-trip with a versioned, distinguishable encoding', () => {
  const key = randomBytes(32);
  const encoded = encryptWithKey(key, 'hunter2');
  expect(encoded).not.toBe('hunter2');
  expect(encoded.startsWith('enc:v1:')).toBe(true);
  const parts = encoded.slice('enc:v1:'.length).split(':');
  expect(parts).toHaveLength(3);
  for (const part of parts) expect(part).toMatch(/^[A-Za-z0-9_-]+$/);
  expect(decryptWithKey(key, encoded)).toBe('hunter2');
});

test('decryptWithKey passes non-prefixed values through unchanged', () => {
  const key = randomBytes(32);
  expect(decryptWithKey(key, 'plaintext')).toBe('plaintext');
  expect(decryptWithKey(key, '')).toBe('');
});

test('decryptWithKey returns malformed encrypted values as stored instead of throwing', () => {
  const key = randomBytes(32);
  expect(decryptWithKey(key, 'enc:v1:truncated')).toBe('enc:v1:truncated');
  expect(decryptWithKey(key, 'enc:v1:aa:bb:cc')).toBe('enc:v1:aa:bb:cc');
});

test('decryptWithKey with the wrong key returns the stored value, never throws', () => {
  const encoded = encryptWithKey(randomBytes(32), 'hunter2');
  expect(decryptWithKey(randomBytes(32), encoded)).toBe(encoded);
});

test('encryptConfig transforms only string values under secret fields', () => {
  const config = { url: 'http://r', apiKey: 'k', max: 5, other: ['a'], nested: { x: 1 } };
  const out = encryptConfig('radarr', config);
  expect(out.url).toBe('http://r');
  expect(out.max).toBe(5);
  expect(out.other).toEqual(['a']);
  expect(out.nested).toEqual({ x: 1 });
  expect(typeof out.apiKey).toBe('string');
  expect(String(out.apiKey).startsWith('enc:v1:')).toBe(true);
  expect(out.apiKey).not.toBe('k');
  expect(decryptConfig('radarr', out)).toEqual(config);
});

test('encryptConfig leaves non-string secret values and missing keys alone', () => {
  const config = { url: 'http://a', pass: 12345 };
  expect(encryptConfig('adguard', config)).toBe(config);
  expect(encryptConfig('radarr', {})).toEqual({});
});

test('unknown integration types pass through unchanged', () => {
  const config = { apiKey: 'k' };
  expect(encryptConfig('not-a-real-type', config)).toBe(config);
  expect(decryptConfig('not-a-real-type', { apiKey: 'enc:v1:x:y:z' })).toEqual({
    apiKey: 'enc:v1:x:y:z',
  });
});

test('encryptConfig is idempotent — no double encryption', () => {
  const once = encryptConfig('radarr', { url: 'http://r', apiKey: 'k' });
  const twice = encryptConfig('radarr', once);
  expect(twice.apiKey).toBe(once.apiKey);
});

test('decryptConfig passes plaintext values through (mixed pre-migration state)', () => {
  expect(decryptConfig('radarr', { url: 'http://r', apiKey: 'still-plain' })).toEqual({
    url: 'http://r',
    apiKey: 'still-plain',
  });
});

test('config helpers honor LABBY_MASTER_KEY set before first use', () => {
  // Another test file sharing this process may have resolved (and memoized) a
  // different key already — forget it so this file's env var is picked up.
  resetMasterKeyForTests();
  const out = encryptConfig('radarr', { apiKey: 'env-key-test' });
  expect(decryptWithKey(Buffer.from(TEST_KEY_HEX, 'hex'), String(out.apiKey))).toBe('env-key-test');
});

// The startup check runs while db.ts loads and can exit the process, so each
// case is a real startup in a child process against its own config directory.
function startWith(dir: string, script: string, masterKey?: string) {
  const env: Record<string, string | undefined> = {
    ...process.env,
    LABBY_DB_PATH: path.join(dir, 'labby.db'),
    LABBY_MASTER_KEY: masterKey,
  };
  if (!masterKey) delete env.LABBY_MASTER_KEY;
  const run = Bun.spawnSync(
    [process.execPath, '-e', `const db = await import('./src/server/db.ts'); ${script}`],
    { env, stdout: 'pipe', stderr: 'pipe' },
  );
  return { code: run.exitCode, out: run.stdout.toString(), err: run.stderr.toString() };
}

const CREATE = `db.createIntegration({ name: 'Films', type: 'radarr',
  config: { apiKey: 'the-secret' }, enabled: true, refreshSeconds: null });`;
const READ = `console.log('KEY=' + db.listIntegrations().find((r) => r.name === 'Films').config.apiKey);`;

test('startup refuses to replace a lost master key, and recovers once it is restored', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'labby-key-'));
  const keyFile = path.join(dir, 'master.key');
  try {
    expect(startWith(dir, CREATE).code).toBe(0);
    const key = readFileSync(keyFile, 'utf8');
    rmSync(keyFile);

    const lost = startWith(dir, READ);
    expect(lost.code).toBe(1);
    expect(lost.err).toContain('master.key is missing');
    expect(existsSync(keyFile)).toBe(false); // no replacement key was written

    // A different key starts, but names the integration it cannot read.
    const wrong = startWith(dir, READ, 'ef'.repeat(32));
    expect(wrong.code).toBe(0);
    expect(wrong.err).toContain('cannot decrypt the secrets of: Films');

    writeFileSync(keyFile, key);
    const restored = startWith(dir, READ);
    expect(restored.code).toBe(0);
    expect(restored.out).toContain('KEY=the-secret');
    expect(restored.err).not.toContain('cannot decrypt');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('blank secrets are not encrypted, and ones already stored read as blank under any key', () => {
  expect(encryptConfig('radarr', { apiKey: '' })).toEqual({ apiKey: '' });
  const stored = encryptWithKey(randomBytes(32), ''); // a key we no longer have
  expect(decryptConfig('radarr', { apiKey: stored })).toEqual({ apiKey: '' });
});

test('stored blank secrets alone do not block startup without a key', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'labby-key-'));
  try {
    const blank = encryptWithKey(randomBytes(32), '');
    const seed = `db.db.query("UPDATE integrations SET type = 'radarr', config = ? WHERE id = 1")
      .run(JSON.stringify({ apiKey: '${blank}' }));`;
    expect(startWith(dir, seed).code).toBe(0);
    expect(existsSync(path.join(dir, 'master.key'))).toBe(false);
    expect(startWith(dir, '').code).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('after a lost key, re-entering a credential leaves no unreadable value behind', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'labby-key-'));
  try {
    // Beszel takes a token or a user and password: the unused token is blank,
    // stored here the way older versions did, encrypted.
    const oldKey = randomBytes(32);
    const config = {
      url: 'http://beszel',
      user: 'me',
      pass: encryptWithKey(oldKey, 'old-pass'),
      token: encryptWithKey(oldKey, ''),
    };
    const seed = `db.db.query("UPDATE integrations SET type = 'beszel', config = ? WHERE id = 1")
      .run(${JSON.stringify(JSON.stringify(config))});`;
    expect(startWith(dir, seed).code).toBe(0);

    const edit = `const { app } = await import('./src/server/app.ts');
      const res = await app.request('/api/integrations/1', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Beszel', type: 'beszel', enabled: false,
          config: { url: 'http://beszel', user: 'me', pass: 'new-pass', token: '' } }),
      });
      console.log('RESULT=' + res.status + JSON.stringify(db.getIntegration(1).config));
      process.exit(0);`;
    const edited = startWith(dir, edit, 'ef'.repeat(32));
    expect(edited.out).toContain('RESULT=200');
    expect(edited.out).toContain('"pass":"new-pass"');
    expect(edited.out).toContain('"token":""');

    const next = startWith(dir, '', 'ef'.repeat(32));
    expect(next.err).not.toContain('cannot decrypt');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
