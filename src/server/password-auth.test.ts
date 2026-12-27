import { afterEach, expect, spyOn, test } from 'bun:test';
import { Hono } from 'hono';
import { app as realApp } from './app';
import {
  createLoginRateLimiter,
  createPasswordCheckGate,
  createPasswordSessionStore,
  type PasswordAuthConfig,
  readAuthConfig,
  withAuth,
} from './auth';

const PASSWORD = 'correct horse battery staple';
const PASSWORD_HASH = Bun.password.hashSync(PASSWORD, { algorithm: 'argon2id' });
const PUBLIC_URL = 'https://labby.example.com';
const OIDC_ENV = {
  LABBY_OIDC_ISSUER: 'https://idp.example.com/application/o/labby/',
  LABBY_OIDC_CLIENT_ID: 'labby',
  LABBY_OIDC_CLIENT_SECRET: 'oidc-secret',
  LABBY_URL: PUBLIC_URL,
};
const PASSWORD_ENV = { LABBY_PASSWORD: PASSWORD, LABBY_URL: PUBLIC_URL };
const HASH_ENV = { LABBY_PASSWORD_HASH: PASSWORD_HASH, LABBY_URL: PUBLIC_URL };

function passwordConfig(env: Record<string, string | undefined>): PasswordAuthConfig {
  const cfg = readAuthConfig(env);
  if (cfg?.mode !== 'password') throw new Error('expected password auth config');
  return cfg;
}

test('readAuthConfig returns null when no password var is set or values are empty', () => {
  expect(readAuthConfig({})).toBeNull();
  expect(readAuthConfig({ LABBY_URL: PUBLIC_URL })).toBeNull();
  expect(readAuthConfig({ LABBY_PASSWORD: '', LABBY_URL: PUBLIC_URL })).toBeNull();
  expect(readAuthConfig({ LABBY_PASSWORD_HASH: '', LABBY_URL: PUBLIC_URL })).toBeNull();
});

test('password login preserves literal whitespace and rejects a whitespace-only password', () => {
  const spaced = '  correct horse battery staple  ';
  const cfg = passwordConfig({ LABBY_PASSWORD: spaced, LABBY_URL: PUBLIC_URL });
  expect(Bun.password.verifySync(spaced, cfg.passwordHash)).toBe(true);
  expect(() => readAuthConfig({ LABBY_PASSWORD: '  ', LABBY_URL: PUBLIC_URL })).toThrow(
    'LABBY_PASSWORD must be at least 15 characters',
  );
});

test('readAuthConfig hashes LABBY_PASSWORD at startup and never returns the plaintext', () => {
  const cfg = passwordConfig(PASSWORD_ENV);
  expect(cfg.publicUrl).toBe(PUBLIC_URL);
  expect(cfg.passwordHash).not.toBe(PASSWORD);
  expect(cfg.passwordHash).toMatch(/^\$argon2id\$/);
  expect(Bun.password.verifySync(PASSWORD, cfg.passwordHash)).toBe(true);
  expect(JSON.stringify(cfg)).not.toContain(PASSWORD);
});

test('readAuthConfig defaults to a 15-character Unicode minimum for a plain password', () => {
  expect(() => readAuthConfig({ LABBY_PASSWORD: '🟢'.repeat(14), LABBY_URL: PUBLIC_URL })).toThrow(
    'LABBY_PASSWORD must be at least 15 characters',
  );
  expect(() =>
    readAuthConfig({ LABBY_PASSWORD: '🟢'.repeat(15), LABBY_URL: PUBLIC_URL }),
  ).not.toThrow();
});

test('readAuthConfig allows a configured password minimum from 12 to 64 characters', () => {
  expect(() =>
    readAuthConfig({
      LABBY_PASSWORD: 'a'.repeat(11),
      LABBY_PASSWORD_MIN_LENGTH: '12',
      LABBY_URL: PUBLIC_URL,
    }),
  ).toThrow('LABBY_PASSWORD must be at least 12 characters');
  expect(() =>
    readAuthConfig({
      LABBY_PASSWORD: 'a'.repeat(12),
      LABBY_PASSWORD_MIN_LENGTH: '12',
      LABBY_URL: PUBLIC_URL,
    }),
  ).not.toThrow();
  for (const value of ['11', '65', '12.5', 'twelve']) {
    expect(() =>
      readAuthConfig({
        LABBY_PASSWORD: PASSWORD,
        LABBY_PASSWORD_MIN_LENGTH: value,
        LABBY_URL: PUBLIC_URL,
      }),
    ).toThrow('LABBY_PASSWORD_MIN_LENGTH');
  }
});

test('readAuthConfig accepts a LABBY_PASSWORD_HASH', () => {
  const cfg = passwordConfig(HASH_ENV);
  expect(cfg.passwordHash).toBe(PASSWORD_HASH);
  expect(cfg.publicUrl).toBe(PUBLIC_URL);
});

test('readAuthConfig rejects weak or non-Argon2id precomputed password hashes', () => {
  const weakArgon2 = Bun.password.hashSync(PASSWORD, {
    algorithm: 'argon2id',
    memoryCost: 8,
    timeCost: 1,
  });
  expect(() => readAuthConfig({ LABBY_PASSWORD_HASH: weakArgon2, LABBY_URL: PUBLIC_URL })).toThrow(
    'LABBY_PASSWORD_HASH',
  );
});

test('readAuthConfig rejects supplied hashes with oversized parameters', () => {
  // Parameter ceilings are enforced before any verification allocates the
  // claimed memory, so these strings need no valid salt/checksum.
  for (const hash of [
    '$argon2id$v=19$m=999999999,t=2,p=1$c2FsdA$aGFzaA',
    '$argon2id$v=19$m=65536,t=99,p=1$c2FsdA$aGFzaA',
    '$argon2id$v=19$m=65536,t=2,p=99$c2FsdA$aGFzaA',
    '$2b$17$c2FsdHNhbHRzYWx0c2FsdA',
    '$2b$31$c2FsdHNhbHRzYWx0c2FsdA',
  ]) {
    expect(() => readAuthConfig({ LABBY_PASSWORD_HASH: hash, LABBY_URL: PUBLIC_URL })).toThrow(
      'LABBY_PASSWORD_HASH',
    );
  }
});

test('readAuthConfig trims copy-paste whitespace around LABBY_PASSWORD_HASH', () => {
  const cfg = passwordConfig({
    LABBY_PASSWORD_HASH: `  ${PASSWORD_HASH}\n`,
    LABBY_URL: PUBLIC_URL,
  });
  expect(cfg.passwordHash).toBe(PASSWORD_HASH);
});

test('readAuthConfig rejects a plain password too long to submit through the login form', () => {
  expect(() => readAuthConfig({ LABBY_PASSWORD: 'a'.repeat(257), LABBY_URL: PUBLIC_URL })).toThrow(
    'LABBY_PASSWORD must be at most 256 characters',
  );
  expect(() =>
    readAuthConfig({ LABBY_PASSWORD: 'a'.repeat(256), LABBY_URL: PUBLIC_URL }),
  ).not.toThrow();
});

test('an empty LABBY_PASSWORD means login off, but warns instead of failing silently', () => {
  const warnSpy = spyOn(console, 'warn').mockImplementation(() => {});
  try {
    expect(readAuthConfig({ LABBY_PASSWORD: '', LABBY_URL: PUBLIC_URL })).toBeNull();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(String(warnSpy.mock.calls[0]?.[0])).toContain('password login is OFF');
  } finally {
    warnSpy.mockRestore();
  }
});

test('LABBY_TRUST_PROXY parses fail-closed and defaults off', () => {
  expect(passwordConfig(PASSWORD_ENV).trustProxy).toBe(false);
  expect(passwordConfig({ ...PASSWORD_ENV, LABBY_TRUST_PROXY: 'false' }).trustProxy).toBe(false);
  expect(passwordConfig({ ...PASSWORD_ENV, LABBY_TRUST_PROXY: '0' }).trustProxy).toBe(false);
  expect(passwordConfig({ ...PASSWORD_ENV, LABBY_TRUST_PROXY: 'true' }).trustProxy).toBe(true);
  expect(passwordConfig({ ...PASSWORD_ENV, LABBY_TRUST_PROXY: '1' }).trustProxy).toBe(true);
  expect(() => readAuthConfig({ ...PASSWORD_ENV, LABBY_TRUST_PROXY: 'treu' })).toThrow(
    'LABBY_TRUST_PROXY',
  );
  // On its own it enables nothing.
  expect(readAuthConfig({ LABBY_TRUST_PROXY: 'true', LABBY_URL: PUBLIC_URL })).toBeNull();
});

test('readAuthConfig rejects invalid password configuration without echoing secrets', () => {
  expect(() => readAuthConfig({ LABBY_PASSWORD: 'too-short', LABBY_URL: PUBLIC_URL })).toThrow(
    'LABBY_PASSWORD',
  );
  expect(() =>
    readAuthConfig({
      LABBY_PASSWORD: PASSWORD,
      LABBY_PASSWORD_HASH: PASSWORD_HASH,
      LABBY_URL: PUBLIC_URL,
    }),
  ).toThrow('Set only one of LABBY_PASSWORD or LABBY_PASSWORD_HASH');

  const badHash = '$argon2id$not-a-real-hash';
  try {
    readAuthConfig({ LABBY_PASSWORD_HASH: badHash, LABBY_URL: PUBLIC_URL });
    throw new Error('expected invalid hash to fail');
  } catch (err) {
    const message = (err as Error).message;
    expect(message).toContain('LABBY_PASSWORD_HASH');
    expect(message).not.toContain(badHash);
  }

  try {
    readAuthConfig({ LABBY_PASSWORD: 'short-secret', LABBY_URL: PUBLIC_URL });
    throw new Error('expected short password to fail');
  } catch (err) {
    expect((err as Error).message).not.toContain('short-secret');
  }
});

test('readAuthConfig fails closed on partial password config without falling back to open', () => {
  expect(() => readAuthConfig({ LABBY_PASSWORD_HASH: 'bad' })).toThrow('LABBY_PASSWORD_HASH');
  expect(() => readAuthConfig({ LABBY_PASSWORD: PASSWORD })).toThrow('LABBY_URL');
  expect(() => readAuthConfig({ LABBY_PASSWORD_TYPO: 'x' })).toThrow(
    'LABBY_PASSWORD or LABBY_PASSWORD_HASH',
  );
});

test('readAuthConfig validates LABBY_URL for password login like OIDC', () => {
  expect(() =>
    readAuthConfig({ LABBY_PASSWORD: PASSWORD, LABBY_URL: 'https://example.com/labby' }),
  ).toThrow('LABBY_URL');
  expect(() =>
    readAuthConfig({ LABBY_PASSWORD: PASSWORD, LABBY_URL: 'http://labby.example.com' }),
  ).toThrow('LABBY_URL');
  expect(
    passwordConfig({ LABBY_PASSWORD: PASSWORD, LABBY_URL: 'http://localhost:8080' }).publicUrl,
  ).toBe('http://localhost:8080');
});

test('readAuthConfig rejects OIDC and password login configured together', () => {
  for (const env of [
    { ...OIDC_ENV, ...PASSWORD_ENV },
    { ...OIDC_ENV, ...HASH_ENV },
  ]) {
    try {
      readAuthConfig(env);
      throw new Error('expected ambiguous config to fail');
    } catch (err) {
      const message = (err as Error).message;
      expect(message).toContain('not both');
      expect(message).not.toContain(PASSWORD);
      expect(message).not.toContain(PASSWORD_HASH);
      expect(message).not.toContain('oidc-secret');
    }
  }
  // OIDC-only config still parses as OIDC.
  expect(readAuthConfig(OIDC_ENV)?.mode).toBe('oidc');
});

test('password session store rotates tokens, expires, and clears', () => {
  let now = 1_000;
  const store = createPasswordSessionStore({ ttlMs: 5_000, now: () => now });
  const first = store.start();
  expect(store.verify(first)).toBe(true);
  expect(store.verify('wrong-token')).toBe(false);

  const second = store.start();
  expect(second).not.toBe(first);
  expect(store.verify(first)).toBe(false);
  expect(store.verify(second)).toBe(true);

  now += 4_999;
  expect(store.verify(second)).toBe(true);
  now += 1;
  expect(store.verify(second)).toBe(false);

  const third = store.start();
  store.clear();
  expect(store.verify(third)).toBe(false);
});

test('login rate limiter locks out, resets, expires, and bounds its map', () => {
  let now = 0;
  const limiter = createLoginRateLimiter({
    maxAttempts: 3,
    windowMs: 60_000,
    maxKeys: 2,
    now: () => now,
  });
  expect(limiter.check('a').allowed).toBe(true);
  expect(limiter.fail('a').allowed).toBe(true);
  expect(limiter.fail('a').allowed).toBe(true);
  const locked = limiter.fail('a');
  expect(locked).toEqual({ allowed: false, retryAfterSeconds: 60 });
  expect(limiter.check('a')).toEqual({ allowed: false, retryAfterSeconds: 60 });

  limiter.reset('a');
  expect(limiter.check('a').allowed).toBe(true);
  expect(limiter.size()).toBe(0);

  limiter.fail('b');
  limiter.fail('b');
  now = 60_000;
  expect(limiter.check('b').allowed).toBe(true);

  limiter.fail('k1');
  limiter.fail('k2');
  limiter.fail('k3');
  expect(limiter.size()).toBe(2);
  // The oldest key was evicted to keep memory bounded.
  expect(limiter.check('k1').allowed).toBe(true);
  expect(limiter.check('k3').allowed).toBe(true);
});

test('password check gate caps concurrent hash verification and releases safely', () => {
  const gate = createPasswordCheckGate(2);
  expect(gate.tryAcquire()).toBe(true);
  expect(gate.tryAcquire()).toBe(true);
  expect(gate.tryAcquire()).toBe(false);
  gate.release();
  expect(gate.tryAcquire()).toBe(true);
  gate.release();
  gate.release();
  gate.release();
  expect(gate.tryAcquire()).toBe(true);
});

function stubApp() {
  const inner = new Hono();
  inner.get('/', (c) => c.text('index'));
  inner.get('/api/data', (c) => c.json({ ok: true }));
  inner.get('/api/stream', (c) => c.text('stream'));
  inner.get('/assets/app.js', (c) => c.text('js'));
  inner.get('/sw.js', (c) => c.text('sw'));
  inner.get('*', (c) => c.text('spa'));
  return inner;
}

function cfg(over: Partial<PasswordAuthConfig> = {}): PasswordAuthConfig {
  return {
    mode: 'password',
    passwordHash: PASSWORD_HASH,
    publicUrl: PUBLIC_URL,
    trustProxy: false,
    ...over,
  };
}

function passwordApp(over: Partial<PasswordAuthConfig> = {}) {
  return withAuth(stubApp(), cfg(over));
}

async function login(
  app: Hono,
  password: string,
  headers: Record<string, string> = {},
): Promise<Response> {
  return app.request('/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
    body: new URLSearchParams({ password }).toString(),
  });
}

async function loginFromAddress(app: Hono, password: string, address: string): Promise<Response> {
  return app.request(
    '/auth/login',
    {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ password }).toString(),
    },
    {
      server: {
        requestIP: () => ({ address, family: 'IPv4', port: 12345 }),
      },
    },
  );
}

function sessionCookie(res: Response): string {
  const raw = res.headers.get('set-cookie') ?? '';
  const match = raw.match(/(?:^|,\s*)((?:__Host-)?labby-session)=([^;]+)/);
  if (!match?.[1]) throw new Error(`no session cookie in: ${raw}`);
  return `${match[1]}=${match[2]}`;
}

const originalConsole = {
  log: console.log,
  warn: console.warn,
  error: console.error,
};
afterEach(() => {
  console.log = originalConsole.log;
  console.warn = originalConsole.warn;
  console.error = originalConsole.error;
});

test('password login issues a secure HttpOnly SameSite cookie and unlocks the app', async () => {
  const app = passwordApp();
  const res = await login(app, PASSWORD);
  expect(res.status).toBe(303);
  expect(res.headers.get('location')).toBe('/');
  const rawCookie = res.headers.get('set-cookie') ?? '';
  expect(rawCookie).toContain('__Host-labby-session=');
  expect(rawCookie).toContain('Path=/');
  expect(rawCookie).toContain('HttpOnly');
  expect(rawCookie).toContain('SameSite=Lax');
  expect(rawCookie).toContain('Secure');
  expect(rawCookie).not.toContain('Domain=');
  expect(rawCookie).toMatch(/Max-Age=604800/);

  const cookie = sessionCookie(res);
  expect(await (await app.request('/', { headers: { cookie } })).text()).toBe('index');
  expect((await app.request('/api/data', { headers: { cookie } })).status).toBe(200);
  expect(await (await app.request('/api/auth/me', { headers: { cookie } })).json()).toEqual({
    name: 'Owner',
    email: '',
  });
  const loginAgain = await app.request('/auth/login', { headers: { cookie } });
  expect(loginAgain.status).toBe(302);
  expect(loginAgain.headers.get('location')).toBe('/');
});

test('password login cookie omits Secure on http://localhost', async () => {
  const app = passwordApp({ publicUrl: 'http://localhost:8080' });
  const res = await login(app, PASSWORD);
  expect(res.status).toBe(303);
  expect(res.headers.get('set-cookie') ?? '').toContain('labby-session=');
  expect(res.headers.get('set-cookie') ?? '').not.toContain('__Host-');
  expect(res.headers.get('set-cookie') ?? '').not.toContain('Secure');
});

test('oversized password login bodies are rejected before password verification', async () => {
  const app = passwordApp();
  const res = await login(app, 'x'.repeat(2_000));
  expect(res.status).toBe(413);
  expect(res.headers.get('set-cookie')).toBeNull();
});

test('password login rejects non-form request bodies', async () => {
  const app = passwordApp();
  const res = await app.request('/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: PASSWORD }),
  });
  expect(res.status).toBe(400);
  expect(res.headers.get('set-cookie')).toBeNull();
});

test('unauthenticated requests get the login screen for pages and 401 for API/SSE', async () => {
  const app = passwordApp();
  const page = await app.request('/');
  expect(page.status).toBe(200);
  const html = await page.text();
  expect(html).toMatch(/"kind":"password-login"|Sign in required/);
  expect(html).toMatch(/labby-auth-screen|Sign in required/);
  expect(html).not.toContain('labby-snapshot');

  for (const path of ['/api/data', '/api/stream', '/api/auth/me']) {
    const res = await app.request(path);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'unauthenticated' });
  }

  expect((await app.request('/assets/app.js')).status).toBe(200);
  expect((await app.request('/sw.js')).status).toBe(200);
  expect((await withAuth(realApp, cfg()).request('/api/config')).status).toBe(401);
});

test('wrong password returns 401 without a cookie or leaking secrets', async () => {
  const logs: string[] = [];
  const record = (...args: unknown[]) => logs.push(args.map(String).join(' '));
  console.log = record;
  console.warn = record;
  console.error = record;

  const app = passwordApp();
  const res = await login(app, 'definitely-the-wrong-password');
  expect(res.status).toBe(401);
  expect(res.headers.get('set-cookie')).toBeNull();
  const body = await res.text();
  expect(body).toContain('Incorrect password.');
  expect(body).not.toContain(PASSWORD);
  expect(body).not.toContain(PASSWORD_HASH);
  expect(body).not.toContain('definitely-the-wrong-password');
  expect(logs.join('\n')).not.toContain(PASSWORD);
  expect(logs.join('\n')).not.toContain(PASSWORD_HASH);
  expect(logs.join('\n')).not.toContain('definitely-the-wrong-password');
});

test('cross-site POST to password login is blocked by the cross-site guard', async () => {
  const app = passwordApp();
  const res = await login(app, PASSWORD, { 'sec-fetch-site': 'cross-site' });
  expect(res.status).toBe(403);
  expect(res.headers.get('set-cookie')).toBeNull();
  expect(await res.json()).toEqual({ error: 'Cross-site request blocked' });
});

test('signing in again rotates the session and invalidates the old cookie', async () => {
  const app = passwordApp();
  const first = await login(app, PASSWORD);
  const firstCookie = sessionCookie(first);
  expect((await app.request('/api/data', { headers: { cookie: firstCookie } })).status).toBe(200);

  const second = await login(app, PASSWORD, { cookie: firstCookie });
  const secondCookie = sessionCookie(second);
  expect(secondCookie).not.toBe(firstCookie);
  expect((await app.request('/api/data', { headers: { cookie: firstCookie } })).status).toBe(401);
  expect((await app.request('/api/data', { headers: { cookie: secondCookie } })).status).toBe(200);
});

test('logout clears the cookie and invalidates the session server-side', async () => {
  const app = passwordApp();
  const res = await login(app, PASSWORD);
  const cookie = sessionCookie(res);

  const logout = await app.request('/auth/logout', { method: 'POST', headers: { cookie } });
  expect(logout.status).toBe(200);
  expect(logout.headers.get('clear-site-data')).toBe('"cache"');
  const rawCookie = logout.headers.get('set-cookie') ?? '';
  expect(rawCookie).toMatch(/(?:__Host-)?labby-session=;/);
  expect(rawCookie).toMatch(/Max-Age=0/i);
  expect(await logout.text()).toMatch(/"kind":"signed-out"|Signed out/);

  expect((await app.request('/api/data', { headers: { cookie } })).status).toBe(401);
  const page = await app.request('/', { headers: { cookie } });
  expect(await page.text()).toMatch(/"kind":"password-login"|Sign in required/);
});

test('cross-site GET cannot log the password user out without Fetch Metadata', async () => {
  const app = passwordApp();
  const res = await login(app, PASSWORD);
  const cookie = sessionCookie(res);

  const logout = await app.request('/auth/logout', { headers: { cookie } });
  expect(await logout.text()).not.toMatch(/"kind":"signed-out"|Signed out/);
  expect((await app.request('/api/data', { headers: { cookie } })).status).toBe(200);
});

test('cross-site POST cannot log the password user out', async () => {
  const app = passwordApp();
  const res = await login(app, PASSWORD);
  const cookie = sessionCookie(res);

  const logout = await app.request('/auth/logout', {
    method: 'POST',
    headers: { cookie, 'sec-fetch-site': 'cross-site' },
  });
  expect(logout.status).toBe(403);
  expect(await logout.json()).toEqual({ error: 'Cross-site request blocked' });
  expect((await app.request('/api/data', { headers: { cookie } })).status).toBe(200);
});

test('unauthenticated logout cannot kill the owner session', async () => {
  const app = passwordApp();
  const res = await login(app, PASSWORD);
  const cookie = sessionCookie(res);
  expect((await app.request('/api/data', { headers: { cookie } })).status).toBe(200);

  // No cookie at all (curl sends no Origin/Sec-Fetch-Site and passes the
  // cross-site guard by design), then a wrong cookie: same signed-out
  // response, but the real session survives both.
  const attempts: Record<string, string>[] = [{}, { cookie: '__Host-labby-session=wrong-token' }];
  for (const headers of attempts) {
    const logout = await app.request('/auth/logout', { method: 'POST', headers });
    expect(logout.status).toBe(200);
    expect(await logout.text()).toMatch(/"kind":"signed-out"|Signed out/);
    expect((await app.request('/api/data', { headers: { cookie } })).status).toBe(200);
  }

  // The holder can still sign out for real.
  const logout = await app.request('/auth/logout', { method: 'POST', headers: { cookie } });
  expect(logout.status).toBe(200);
  expect((await app.request('/api/data', { headers: { cookie } })).status).toBe(401);
});

test('LABBY_TRUST_PROXY keys the per-client throttle by forwarded client IP', async () => {
  const app = passwordApp({ trustProxy: true });
  const from = (ip: string) => login(app, 'wrong', { 'x-forwarded-for': `${ip}, 10.0.0.1` });
  for (let i = 0; i < 4; i++) {
    expect((await from('192.0.2.1')).status).toBe(401);
  }
  expect((await from('192.0.2.1')).status).toBe(429);
  // A different forwarded client still has its own bucket.
  expect((await from('192.0.2.2')).status).toBe(401);
  expect((await login(app, PASSWORD, { 'x-forwarded-for': '192.0.2.2' })).status).toBe(303);
});

test('without LABBY_TRUST_PROXY, X-Forwarded-For cannot dodge the throttle', async () => {
  const app = passwordApp();
  for (let i = 0; i < 4; i++) {
    expect((await login(app, 'wrong', { 'x-forwarded-for': `192.0.2.${i + 1}` })).status).toBe(401);
  }
  expect((await login(app, 'wrong', { 'x-forwarded-for': '192.0.2.99' })).status).toBe(429);
});

test('LABBY_TRUST_PROXY falls back to the socket bucket on a malformed header', async () => {
  const app = passwordApp({ trustProxy: true });
  for (let i = 0; i < 4; i++) {
    expect((await login(app, 'wrong', { 'x-forwarded-for': 'not-an-ip' })).status).toBe(401);
  }
  expect((await login(app, 'wrong', { 'x-forwarded-for': 'also-not-an-ip' })).status).toBe(429);
});

test('failed attempts are rate-limited with Retry-After, blocking even the right password', async () => {
  const app = passwordApp();
  for (let i = 0; i < 4; i++) {
    expect((await login(app, 'wrong')).status).toBe(401);
  }
  const limited = await login(app, 'wrong');
  expect(limited.status).toBe(429);
  const retryAfter = Number(limited.headers.get('retry-after'));
  expect(retryAfter).toBeGreaterThan(0);
  expect(await limited.text()).toContain('Too many sign-in attempts');

  const blockedCorrect = await login(app, PASSWORD);
  expect(blockedCorrect.status).toBe(429);
  expect(blockedCorrect.headers.get('set-cookie')).toBeNull();
});

test('instance-wide login limit blocks distributed guesses across client addresses', async () => {
  const app = passwordApp();
  for (let attempt = 0; attempt < 20; attempt++) {
    const res = await loginFromAddress(app, 'definitely-wrong-password', `192.0.2.${attempt + 1}`);
    expect(res.status).toBe(attempt === 19 ? 429 : 401);
  }
  const correct = await loginFromAddress(app, PASSWORD, '192.0.2.99');
  expect(correct.status).toBe(429);
  expect(correct.headers.get('retry-after')).not.toBeNull();
});

test('a successful sign-in clears earlier failed attempts', async () => {
  const app = passwordApp();
  for (let i = 0; i < 4; i++) {
    expect((await login(app, 'wrong')).status).toBe(401);
  }
  expect((await login(app, PASSWORD)).status).toBe(303);
  for (let i = 0; i < 4; i++) {
    expect((await login(app, 'wrong')).status).toBe(401);
  }
  expect((await login(app, PASSWORD)).status).toBe(303);
});

test('authenticated password session reaches the real app API and SSE stream', async () => {
  const app = withAuth(realApp, cfg());
  const res = await login(app, PASSWORD);
  const cookie = sessionCookie(res);

  expect((await app.request('/api/integrations/types', { headers: { cookie } })).status).toBe(200);
  const stream = await app.request('/api/stream', { headers: { cookie } });
  expect(stream.status).toBe(200);
  stream.body?.cancel();
});

test('password login works with a bcrypt hash as well', async () => {
  const bcryptHash = Bun.password.hashSync(PASSWORD, { algorithm: 'bcrypt', cost: 12 });
  const app = withAuth(stubApp(), cfg({ passwordHash: bcryptHash }));
  const res = await login(app, PASSWORD);
  expect(res.status).toBe(303);
  expect(sessionCookie(res)).toMatch(/(?:__Host-)?labby-session=/);
});

test('config errors are logged without leaking password or hash', () => {
  const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
  try {
    try {
      readAuthConfig({ ...OIDC_ENV, ...PASSWORD_ENV });
    } catch (err) {
      console.error(`Auth config error: ${(err as Error).message}`);
    }
    const logged = errorSpy.mock.calls.map((args) => args.join(' ')).join('\n');
    expect(logged).toContain('Auth config error');
    expect(logged).not.toContain(PASSWORD);
    expect(logged).not.toContain(PASSWORD_HASH);
  } finally {
    errorSpy.mockRestore();
  }
});
