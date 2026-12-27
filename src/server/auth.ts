import { createHash, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import {
  getAuth,
  getAuthorizationServer,
  initOidcAuthMiddleware,
  type OidcClaimsHook,
  oidcAuthMiddleware,
  processOAuthCallback,
  revokeSession,
} from '@hono/oidc-auth';
import { type Context, Hono, type MiddlewareHandler } from 'hono';
import { getConnInfo } from 'hono/bun';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { type AuthScreen, readShell, renderShell } from './shell';

const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function hostOf(url: string): string | null {
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}

/**
 * Refuse writes a browser sent on behalf of another site. Browsers tag every
 * request with Sec-Fetch-Site; older ones still send Origin on writes. Scripts
 * send neither and pass, so curl/automation keeps working. Cross-origin JSON
 * already fails CORS preflight — this stops the "simple" form/text requests
 * that don't preflight.
 */
export function crossSiteGuard(): MiddlewareHandler {
  return async (c, next) => {
    if (UNSAFE_METHODS.has(c.req.method)) {
      const site = c.req.header('sec-fetch-site');
      if (site === 'cross-site' || site === 'same-site') {
        return c.json({ error: 'Cross-site request blocked' }, 403);
      }
      const origin = c.req.header('origin');
      if (site === undefined && origin !== undefined) {
        const originHost = hostOf(origin);
        const forwarded = c.req.header('x-forwarded-host')?.split(',')[0]?.trim();
        const hosts = [forwarded, c.req.header('host'), hostOf(c.req.url)];
        if (originHost === null || !hosts.includes(originHost)) {
          return c.json({ error: 'Cross-site request blocked' }, 403);
        }
      }
    }
    await next();
  };
}

export type OidcAuthConfig = {
  mode: 'oidc';
  issuer: string;
  clientId: string;
  clientSecret: string;
  /** Public origin without trailing slash, e.g. https://labby.example.com */
  publicUrl: string;
  scopes: string;
  sessionSecret: string;
  /** Lowercased. */
  allowedEmails: string[];
  allowedGroups: string[];
};

export type PasswordAuthConfig = {
  mode: 'password';
  /** Bun password hash (Argon2id or bcrypt). Never logged or returned. */
  passwordHash: string;
  /** Public origin without trailing slash, e.g. https://labby.example.com */
  publicUrl: string;
  /**
   * Key the per-client login throttle by the first X-Forwarded-For entry
   * instead of the socket address. Only safe behind a proxy that overwrites
   * that header; off by default.
   */
  trustProxy: boolean;
};

export type AuthConfig = OidcAuthConfig | PasswordAuthConfig;

const PASSWORD_MIN_LENGTH_DEFAULT = 15;
const PASSWORD_MIN_LENGTH_MIN = 12;
const PASSWORD_MIN_LENGTH_MAX = 64;
// The login body is capped at 1 KiB, so a longer passphrase could be
// configured yet never typed. Reject it at startup instead.
const PASSWORD_MAX_LENGTH = 256;
// Ceilings for a supplied hash: floors stop weak hashes, ceilings stop a
// crafted LABBY_PASSWORD_HASH from exhausting memory/CPU at boot and login.
const ARGON2_MAX_MEMORY_KIB = 256 * 1024;
const ARGON2_MAX_TIME_COST = 10;
const ARGON2_MAX_PARALLELISM = 8;
const BCRYPT_MAX_COST = 16;
const PASSWORD_SESSION_COOKIE = 'labby-session';
const PASSWORD_SECURE_SESSION_COOKIE = '__Host-labby-session';
const PASSWORD_LOGIN_BODY_LIMIT = 1024;
const PASSWORD_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const PASSWORD_SESSION_TTL_SECONDS = Math.floor(PASSWORD_SESSION_TTL_MS / 1000);
const LOGIN_MAX_ATTEMPTS = 5;
const LOGIN_GLOBAL_MAX_ATTEMPTS = 20;
const LOGIN_MAX_CONCURRENT_CHECKS = 2;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_KEYS = 256;

type Env = Record<string, string | undefined>;

function value(env: Env, key: string): string | undefined {
  const v = env[key]?.trim();
  return v ? v : undefined;
}

function required(env: Env, key: string, method: string): string {
  const v = value(env, key);
  if (!v) throw new Error(`${key} is required when ${method} is configured`);
  return v;
}

function parseUrl(raw: string, key: string): URL {
  try {
    return new URL(raw);
  } catch {
    throw new Error(`${key} is not a valid URL`);
  }
}

function list(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function randomSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function readPublicUrl(env: Env, method: string): string {
  const publicUrl = parseUrl(required(env, 'LABBY_URL', method), 'LABBY_URL');
  if (publicUrl.pathname !== '/' || publicUrl.search || publicUrl.hash) {
    throw new Error('LABBY_URL must be an origin without a path, e.g. https://labby.example.com');
  }
  const LOCALHOST_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);
  if (publicUrl.protocol === 'http:' && !LOCALHOST_HOSTNAMES.has(publicUrl.hostname)) {
    throw new Error(
      'LABBY_URL must use https:// (session cookies are Secure); http:// is only allowed for localhost',
    );
  }
  return publicUrl.origin;
}

function readOidcConfig(env: Env): OidcAuthConfig {
  const issuer = required(env, 'LABBY_OIDC_ISSUER', 'OIDC login');
  if (parseUrl(issuer, 'LABBY_OIDC_ISSUER').protocol !== 'https:') {
    throw new Error('LABBY_OIDC_ISSUER must be an https:// URL');
  }
  const clientId = required(env, 'LABBY_OIDC_CLIENT_ID', 'OIDC login');
  const clientSecret = required(env, 'LABBY_OIDC_CLIENT_SECRET', 'OIDC login');
  const publicUrl = readPublicUrl(env, 'OIDC login');

  const providedSecret = value(env, 'LABBY_OIDC_SESSION_SECRET');
  if (providedSecret !== undefined && providedSecret.length < 32) {
    throw new Error('LABBY_OIDC_SESSION_SECRET must be at least 32 characters');
  }

  return {
    mode: 'oidc',
    issuer,
    clientId,
    clientSecret,
    publicUrl,
    scopes: value(env, 'LABBY_OIDC_SCOPES') ?? 'openid email profile',
    // ponytail: unset → per-process secret; a restart sends users back through the provider
    sessionSecret: providedSecret ?? randomSecret(),
    allowedEmails: list(env.LABBY_OIDC_ALLOWED_EMAILS).map((e) => e.toLowerCase()),
    allowedGroups: list(env.LABBY_OIDC_ALLOWED_GROUPS),
  };
}

function isValidPasswordHash(hash: string): boolean {
  const argon2 = hash.match(/^\$argon2id\$v=\d+\$m=(\d+),t=(\d+),p=(\d+)\$/);
  const bcrypt = hash.match(/^\$2[aby]\$(\d{2})\$/);
  // Parameter bounds are checked before verifySync below, so an oversized
  // hash is rejected without ever allocating its claimed memory.
  const argon2InRange =
    argon2 !== null &&
    Number(argon2[1]) >= 19_456 &&
    Number(argon2[1]) <= ARGON2_MAX_MEMORY_KIB &&
    Number(argon2[2]) >= 2 &&
    Number(argon2[2]) <= ARGON2_MAX_TIME_COST &&
    Number(argon2[3]) >= 1 &&
    Number(argon2[3]) <= ARGON2_MAX_PARALLELISM;
  const bcryptInRange =
    bcrypt !== null && Number(bcrypt[1]) >= 12 && Number(bcrypt[1]) <= BCRYPT_MAX_COST;
  if (!argon2InRange && !bcryptInRange) return false;
  try {
    Bun.password.verifySync('labby-password-hash-check', hash);
    return true;
  } catch {
    return false;
  }
}

function readPasswordMinLength(env: Env): number {
  const raw = value(env, 'LABBY_PASSWORD_MIN_LENGTH');
  if (raw === undefined) return PASSWORD_MIN_LENGTH_DEFAULT;
  if (!/^\d+$/.test(raw)) {
    throw new Error(
      `LABBY_PASSWORD_MIN_LENGTH must be an integer between ${PASSWORD_MIN_LENGTH_MIN} and ${PASSWORD_MIN_LENGTH_MAX}`,
    );
  }
  const minLength = Number(raw);
  if (minLength < PASSWORD_MIN_LENGTH_MIN || minLength > PASSWORD_MIN_LENGTH_MAX) {
    throw new Error(
      `LABBY_PASSWORD_MIN_LENGTH must be an integer between ${PASSWORD_MIN_LENGTH_MIN} and ${PASSWORD_MIN_LENGTH_MAX}`,
    );
  }
  return minLength;
}

function readTrustProxy(env: Env): boolean {
  const raw = value(env, 'LABBY_TRUST_PROXY')?.toLowerCase();
  if (raw === undefined || raw === 'false' || raw === '0') return false;
  if (raw === 'true' || raw === '1') return true;
  throw new Error('LABBY_TRUST_PROXY must be true or false');
}

function readPasswordConfig(env: Env): PasswordAuthConfig {
  const minPasswordLength = readPasswordMinLength(env);
  // Plain passwords keep literal whitespace (it may be part of the
  // passphrase); a hash never contains any, so trim copy-paste newlines.
  const plain = env.LABBY_PASSWORD || undefined;
  const hash = env.LABBY_PASSWORD_HASH?.trim() || undefined;
  if (plain !== undefined && hash !== undefined) {
    throw new Error('Set only one of LABBY_PASSWORD or LABBY_PASSWORD_HASH');
  }
  if (plain === undefined && hash === undefined) {
    throw new Error(
      'LABBY_PASSWORD or LABBY_PASSWORD_HASH is required when password login is configured',
    );
  }
  let passwordHash: string;
  if (plain !== undefined) {
    const length = Array.from(plain).length;
    if (length < minPasswordLength) {
      throw new Error(`LABBY_PASSWORD must be at least ${minPasswordLength} characters`);
    }
    if (length > PASSWORD_MAX_LENGTH) {
      throw new Error(
        `LABBY_PASSWORD must be at most ${PASSWORD_MAX_LENGTH} characters (the sign-in form cannot submit a longer one)`,
      );
    }
    passwordHash = Bun.password.hashSync(plain, { algorithm: 'argon2id' });
  } else {
    if (!isValidPasswordHash(hash as string)) {
      throw new Error(
        'LABBY_PASSWORD_HASH is not a valid Bun password hash (see the security guide for how to generate one)',
      );
    }
    passwordHash = hash as string;
  }
  return {
    mode: 'password',
    passwordHash,
    publicUrl: readPublicUrl(env, 'password login'),
    trustProxy: readTrustProxy(env),
  };
}

/**
 * Login is on as soon as any LABBY_OIDC_* or LABBY_PASSWORD* var has a value.
 * A partial, invalid, or ambiguous setup throws instead of returning null: a
 * typo must never leave Labby unprotected.
 */
export function readAuthConfig(env: Env): AuthConfig | null {
  const oidcEnabled = Object.keys(env).some((k) => k.startsWith('LABBY_OIDC_') && value(env, k));
  const passwordEnabled = Object.keys(env).some(
    (k) =>
      (k === 'LABBY_PASSWORD' || k.startsWith('LABBY_PASSWORD_')) &&
      env[k] !== undefined &&
      env[k] !== '',
  );
  if (oidcEnabled && passwordEnabled) {
    throw new Error(
      'Configure either OIDC login (LABBY_OIDC_*) or password login (LABBY_PASSWORD / LABBY_PASSWORD_HASH), not both',
    );
  }
  if (oidcEnabled) return readOidcConfig(env);
  if (passwordEnabled) return readPasswordConfig(env);
  // Empty means off, exactly like the OIDC vars — compose interpolation
  // (${LABBY_PASSWORD:-}) relies on it. But never silently: an operator who
  // set the variable and forgot the value must see that login is off.
  if (env.LABBY_PASSWORD === '' || env.LABBY_PASSWORD_HASH === '') {
    console.warn(
      'LABBY_PASSWORD/LABBY_PASSWORD_HASH is set but empty: password login is OFF. ' +
        'Set a password or remove the variable.',
    );
  }
  return null;
}

const SESSION_COOKIE = 'oidc-auth'; // library default name
const PUBLIC_PATH = /^\/(assets|fonts|icons)\/|^\/(manifest\.webmanifest|sw\.js|healthz)$/;

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

export function isAllowed(
  cfg: OidcAuthConfig,
  claims: { email?: unknown; groups?: unknown },
): boolean {
  if (cfg.allowedEmails.length === 0 && cfg.allowedGroups.length === 0) return true;
  const email = str(claims.email).toLowerCase();
  if (email && cfg.allowedEmails.includes(email)) return true;
  return strings(claims.groups).some((g) => cfg.allowedGroups.includes(g));
}

/**
 * What the session cookie keeps. Only groups named in the allowlist are stored:
 * a user in hundreds of groups would otherwise push the cookie past the
 * browser's ~4 KB limit, the cookie gets dropped, and login loops.
 */
export function claimsHook(cfg: OidcAuthConfig): OidcClaimsHook {
  return async (orig, claims) => {
    const groups = Array.isArray(claims?.groups) ? strings(claims.groups) : strings(orig?.groups);
    return {
      sub: str(claims?.sub) || str(orig?.sub),
      email: str(claims?.email) || str(orig?.email),
      name: str(claims?.name) || str(claims?.preferred_username) || str(orig?.name),
      groups: groups.filter((g) => cfg.allowedGroups.includes(g)),
    };
  };
}

/**
 * "Not allowed" / "Signed out" / password sign-in in Labby's own UI: the
 * shared shell (theme, palette, custom CSS) with a marker the web app renders
 * as AuthScreen.svelte. Plain text only when the web app isn't built (dev
 * without `bun run build`).
 */
async function authScreen(
  c: Context,
  screen: AuthScreen,
  status: 200 | 400 | 401 | 403 | 429,
): Promise<Response> {
  const html = await readShell();
  c.header('Cache-Control', 'no-store');
  if (html) return c.html(renderShell(html, { authScreen: screen }), status);
  const text =
    screen.kind === 'forbidden'
      ? `Not allowed: signed in as ${screen.user}`
      : screen.kind === 'sign-in-failed'
        ? 'Sign-in did not complete'
        : screen.kind === 'password-login'
          ? (screen.error ?? 'Sign in required')
          : 'Signed out';
  return c.text(text, status);
}

function safeEqual(a: string, b: string): boolean {
  const left = createHash('sha256').update(a).digest();
  const right = createHash('sha256').update(b).digest();
  return timingSafeEqual(left, right);
}

export type PasswordSessionStore = {
  start: () => string;
  verify: (token: string | undefined) => boolean;
  clear: () => void;
};

/**
 * One active session: a new sign-in rotates the token and invalidates the old cookie.
 * shortcut: one in-memory session per process, so a restart signs out and a second
 * replica wouldn't share it; upgrade to a shared session table if Labby ever runs
 * multi-replica or sessions must survive restarts.
 */
export function createPasswordSessionStore(
  opts: { ttlMs?: number; now?: () => number } = {},
): PasswordSessionStore {
  const ttlMs = opts.ttlMs ?? PASSWORD_SESSION_TTL_MS;
  const now = opts.now ?? Date.now;
  let current: { tokenHash: string; expiresAt: number } | null = null;
  return {
    start() {
      const token = randomSecret();
      current = {
        tokenHash: createHash('sha256').update(token).digest('hex'),
        expiresAt: now() + ttlMs,
      };
      return token;
    },
    verify(token) {
      if (!token || !current) return false;
      if (now() >= current.expiresAt) {
        current = null;
        return false;
      }
      const tokenHash = createHash('sha256').update(token).digest('hex');
      return safeEqual(tokenHash, current.tokenHash);
    },
    clear() {
      current = null;
    },
  };
}

export type RateLimitResult = { allowed: true } | { allowed: false; retryAfterSeconds: number };

export type LoginRateLimiter = {
  check: (key: string) => RateLimitResult;
  fail: (key: string) => RateLimitResult;
  reset: (key: string) => void;
  size: () => number;
};

export type PasswordCheckGate = {
  tryAcquire: () => boolean;
  release: () => void;
};

export function createPasswordCheckGate(
  maxConcurrent = LOGIN_MAX_CONCURRENT_CHECKS,
): PasswordCheckGate {
  let active = 0;
  return {
    tryAcquire() {
      if (active >= maxConcurrent) return false;
      active += 1;
      return true;
    },
    release() {
      active = Math.max(0, active - 1);
    },
  };
}

/**
 * Per-client failed-attempt limiter with a fixed window. The map is capped so
 * an attacker cycling client keys cannot grow memory without bound.
 * shortcut: keyed by socket address unless LABBY_TRUST_PROXY keys it by the
 * forwarded client IP, and a restart clears counters; upgrade to shared
 * storage if limits must survive restarts or replicas.
 */
export function createLoginRateLimiter(
  opts: { maxAttempts?: number; windowMs?: number; maxKeys?: number; now?: () => number } = {},
): LoginRateLimiter {
  const maxAttempts = opts.maxAttempts ?? LOGIN_MAX_ATTEMPTS;
  const windowMs = opts.windowMs ?? LOGIN_WINDOW_MS;
  const maxKeys = opts.maxKeys ?? LOGIN_MAX_KEYS;
  const now = opts.now ?? Date.now;
  const entries = new Map<string, { count: number; resetAt: number }>();

  const retryAfterSeconds = (resetAt: number) => Math.max(1, Math.ceil((resetAt - now()) / 1000));

  function prune() {
    const currentTime = now();
    for (const [key, entry] of entries) {
      if (entry.resetAt <= currentTime) entries.delete(key);
    }
  }

  return {
    check(key) {
      const entry = entries.get(key);
      if (!entry) return { allowed: true };
      const currentTime = now();
      if (entry.resetAt <= currentTime) {
        entries.delete(key);
        return { allowed: true };
      }
      if (entry.count >= maxAttempts) {
        return { allowed: false, retryAfterSeconds: retryAfterSeconds(entry.resetAt) };
      }
      return { allowed: true };
    },
    fail(key) {
      prune();
      let entry = entries.get(key);
      if (!entry) {
        if (entries.size >= maxKeys) {
          const oldest = entries.keys().next().value;
          if (oldest !== undefined) entries.delete(oldest);
        }
        entry = { count: 0, resetAt: now() + windowMs };
        entries.set(key, entry);
      }
      entry.count += 1;
      if (entry.count >= maxAttempts) {
        return { allowed: false, retryAfterSeconds: retryAfterSeconds(entry.resetAt) };
      }
      return { allowed: true };
    },
    reset(key) {
      entries.delete(key);
    },
    size() {
      return entries.size;
    },
  };
}

function clientKey(c: Context, trustProxy: boolean): string {
  if (trustProxy) {
    // Only with LABBY_TRUST_PROXY: the operator guarantees a proxy in front
    // that overwrites X-Forwarded-For, so its first entry is the real
    // client. Anything unparseable falls back to the socket address.
    const forwarded = c.req.header('x-forwarded-for')?.split(',')[0]?.trim();
    if (forwarded && forwarded.length <= 45 && isIP(forwarded)) return forwarded;
  }
  try {
    // Deliberately not X-Forwarded-For by default: it is spoofable without
    // a trusted-proxy config.
    return getConnInfo(c).remote.address ?? 'unknown';
  } catch {
    // app.request() in tests has no Bun server; real Bun.serve always does.
    return 'unknown';
  }
}

function retryMessage(seconds: number): string {
  if (seconds >= 60) {
    const minutes = Math.ceil(seconds / 60);
    return `Too many sign-in attempts. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`;
  }
  return `Too many sign-in attempts. Try again in ${seconds} second${seconds === 1 ? '' : 's'}.`;
}

async function verifyPassword(password: string, hash: string): Promise<boolean> {
  try {
    return await Bun.password.verify(password, hash);
  } catch {
    return false;
  }
}

type PasswordFormResult =
  | { kind: 'ok'; password: string }
  | { kind: 'too-large' }
  | { kind: 'invalid' };

async function readPasswordForm(c: Context): Promise<PasswordFormResult> {
  const contentType = c.req.header('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
  if (contentType !== 'application/x-www-form-urlencoded') return { kind: 'invalid' };

  const body = c.req.raw.body;
  if (!body) return { kind: 'ok', password: '' };
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value: chunk } = await reader.read();
      if (done) break;
      length += chunk.byteLength;
      if (length > PASSWORD_LOGIN_BODY_LIMIT) {
        await reader.cancel();
        return { kind: 'too-large' };
      }
      chunks.push(chunk);
    }
  } catch {
    return { kind: 'invalid' };
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    const fields = new URLSearchParams(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    return { kind: 'ok', password: fields.get('password') ?? '' };
  } catch {
    return { kind: 'invalid' };
  }
}

function passwordSessionCookie(cfg: PasswordAuthConfig): string {
  return cfg.publicUrl.startsWith('https://')
    ? PASSWORD_SECURE_SESSION_COOKIE
    : PASSWORD_SESSION_COOKIE;
}

async function passwordLoginScreen(
  c: Context,
  error: string | undefined,
  status: 200 | 401 | 429,
): Promise<Response> {
  return authScreen(
    c,
    error ? { kind: 'password-login', error } : { kind: 'password-login' },
    status,
  );
}

async function handlePasswordLogin(
  c: Context,
  cfg: PasswordAuthConfig,
  sessions: PasswordSessionStore,
  limiter: LoginRateLimiter,
  globalLimiter: LoginRateLimiter,
  checkGate: PasswordCheckGate,
): Promise<Response> {
  const key = clientKey(c, cfg.trustProxy);
  const beforeClient = limiter.check(key);
  const beforeAccount = globalLimiter.check('account');
  let blocked: Extract<RateLimitResult, { allowed: false }> | null = null;
  if (!beforeClient.allowed) blocked = beforeClient;
  else if (!beforeAccount.allowed) blocked = beforeAccount;
  if (blocked) {
    c.header('Retry-After', String(blocked.retryAfterSeconds));
    return passwordLoginScreen(c, retryMessage(blocked.retryAfterSeconds), 429);
  }

  const form = await readPasswordForm(c);
  if (form.kind === 'too-large') {
    c.header('Cache-Control', 'no-store');
    return c.text('Password request too large', 413);
  }
  if (form.kind === 'invalid') {
    c.header('Cache-Control', 'no-store');
    return c.text('Invalid login request', 400);
  }
  if (!checkGate.tryAcquire()) {
    c.header('Retry-After', '1');
    return passwordLoginScreen(c, 'Too many sign-in attempts. Try again in 1 second.', 429);
  }
  let passwordIsValid: boolean;
  try {
    passwordIsValid = await verifyPassword(form.password, cfg.passwordHash);
  } finally {
    checkGate.release();
  }
  if (!passwordIsValid) {
    const afterClient = limiter.fail(key);
    const afterAccount = globalLimiter.fail('account');
    let blocked: Extract<RateLimitResult, { allowed: false }> | null = null;
    if (!afterClient.allowed) blocked = afterClient;
    else if (!afterAccount.allowed) blocked = afterAccount;
    if (blocked) {
      c.header('Retry-After', String(blocked.retryAfterSeconds));
      return passwordLoginScreen(c, retryMessage(blocked.retryAfterSeconds), 429);
    }
    return passwordLoginScreen(c, 'Incorrect password.', 401);
  }

  limiter.reset(key);
  globalLimiter.reset('account');
  const token = sessions.start();
  setCookie(c, passwordSessionCookie(cfg), token, {
    path: '/',
    httpOnly: true,
    sameSite: 'Lax',
    secure: cfg.publicUrl.startsWith('https://'),
    maxAge: PASSWORD_SESSION_TTL_SECONDS,
  });
  c.header('Cache-Control', 'no-store');
  return c.redirect('/', 303);
}

function passwordGate(sessions: PasswordSessionStore, cookieName: string): MiddlewareHandler {
  // ponytail: like OIDC, SSE auth is checked at connect; an open stream
  // outlives logout/expiry/rotation until it reconnects. Closing streams on
  // session clear needs a registry shared with app.ts's stream handler.
  return async (c, next) => {
    const path = c.req.path;
    if (PUBLIC_PATH.test(path)) return next();
    const authed = sessions.verify(getCookie(c, cookieName));
    if (path.startsWith('/api/')) {
      if (!authed) return c.json({ error: 'unauthenticated' }, 401);
      return next();
    }
    if (!authed) return authScreen(c, { kind: 'password-login' }, 200);
    return next();
  };
}

async function oidcLogout(c: Context, cfg: OidcAuthConfig): Promise<Response> {
  let endSession: string | undefined;
  try {
    endSession = (await getAuthorizationServer(c)).end_session_endpoint;
  } catch {
    // provider unreachable: still clear the local session below
  }
  try {
    await revokeSession(c); // deletes the cookie first, then revokes the refresh token
  } catch {
    // revocation is best effort
  }
  deleteCookie(c, SESSION_COOKIE, { path: '/' });
  // Drops service-worker caches, including a cached index.html that inlines widget data.
  c.header('Clear-Site-Data', '"cache"');
  if (endSession) {
    // Without provider logout, the next visit signs straight back in via the provider session.
    const url = new URL(endSession);
    url.searchParams.set('client_id', cfg.clientId);
    url.searchParams.set('post_logout_redirect_uri', `${cfg.publicUrl}/`);
    return c.redirect(url.toString());
  }
  return authScreen(c, { kind: 'signed-out' }, 200);
}

function oidcGate(cfg: OidcAuthConfig): MiddlewareHandler {
  const login = oidcAuthMiddleware();
  return async (c, next) => {
    const path = c.req.path;
    if (PUBLIC_PATH.test(path)) return next();

    // ponytail: SSE auth is checked at connect; an open stream outlives session
    // expiry until it reconnects. Close streams at ssnexp if that ever matters.
    const auth = await getAuth(c);
    if (path.startsWith('/api/')) {
      // fetch/EventSource can't follow a redirect to a cross-origin login page.
      if (!auth) return c.json({ error: 'unauthenticated' }, 401);
      if (!isAllowed(cfg, auth)) return c.json({ error: 'forbidden' }, 403);
      return next();
    }
    if (auth && !isAllowed(cfg, auth)) {
      const user = str(auth.email) || str(auth.name) || str(auth.sub);
      return authScreen(c, { kind: 'forbidden', user }, 403);
    }
    return login(c, next);
  };
}

function withOidcAuth(app: Hono, cfg: OidcAuthConfig): Hono {
  const root = new Hono();
  root.use(
    initOidcAuthMiddleware({
      OIDC_ISSUER: cfg.issuer,
      OIDC_CLIENT_ID: cfg.clientId,
      OIDC_CLIENT_SECRET: cfg.clientSecret,
      OIDC_AUTH_SECRET: cfg.sessionSecret,
      OIDC_REDIRECT_URI: `${cfg.publicUrl}/auth/callback`,
      OIDC_AUTH_EXTERNAL_URL: cfg.publicUrl,
      OIDC_SCOPES: cfg.scopes,
    }),
  );
  const hook = claimsHook(cfg);
  root.use(async (c, next) => {
    c.set('oidcClaimsHook', hook);
    await next();
  });
  // Explicit route: the library's own callback detection compares origins, and
  // behind a TLS-terminating proxy the request URL is http:// — it would never match.
  root.get('/auth/callback', async (c) => {
    try {
      return await processOAuthCallback(c);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`OIDC sign-in callback failed: ${message}`);
      // The library keeps one state/nonce/code_verifier cookie, overwritten by
      // every page load and deleted by every callback: parallel tabs, a
      // stale/back-button callback, or a host other than LABBY_URL throw here.
      // Another tab may have already completed sign-in, so check for a session
      // before giving up — but never redirect to the provider automatically,
      // or a misconfigured client loops forever.
      let auth: Awaited<ReturnType<typeof getAuth>> = null;
      try {
        auth = await getAuth(c);
      } catch {
        auth = null;
      }
      if (auth && isAllowed(cfg, auth)) return c.redirect('/');
      return authScreen(c, { kind: 'sign-in-failed' }, 400);
    }
  });
  root.post('/auth/logout', crossSiteGuard(), (c) => oidcLogout(c, cfg));
  root.use(oidcGate(cfg));
  root.get('/api/auth/me', async (c) => {
    const auth = await getAuth(c);
    return c.json({ name: str(auth?.name), email: str(auth?.email) });
  });
  root.route('/', app);
  return root;
}

function withPasswordAuth(app: Hono, cfg: PasswordAuthConfig): Hono {
  const root = new Hono();
  const sessions = createPasswordSessionStore();
  const limiter = createLoginRateLimiter();
  const globalLimiter = createLoginRateLimiter({
    maxAttempts: LOGIN_GLOBAL_MAX_ATTEMPTS,
    maxKeys: 1,
  });
  const checkGate = createPasswordCheckGate();
  const cookieName = passwordSessionCookie(cfg);

  root.get('/auth/login', async (c) => {
    if (sessions.verify(getCookie(c, cookieName))) return c.redirect('/');
    return passwordLoginScreen(c, undefined, 200);
  });
  root.post('/auth/login', crossSiteGuard(), (c) =>
    handlePasswordLogin(c, cfg, sessions, limiter, globalLimiter, checkGate),
  );
  root.post('/auth/logout', crossSiteGuard(), async (c) => {
    // The session is global, so only its holder may end it: an
    // unauthenticated POST (curl sends no Origin/Sec-Fetch-Site and passes
    // the guard by design) must not sign the owner out. The response is
    // the same either way, so it leaks nothing about session state.
    if (sessions.verify(getCookie(c, cookieName))) sessions.clear();
    deleteCookie(c, cookieName, { path: '/', secure: cfg.publicUrl.startsWith('https://') });
    // Drops service-worker caches, including a cached index.html that inlines widget data.
    c.header('Clear-Site-Data', '"cache"');
    return authScreen(c, { kind: 'signed-out' }, 200);
  });
  root.use(passwordGate(sessions, cookieName));
  root.get('/api/auth/me', (c) => c.json({ name: 'Owner', email: '' }));
  root.route('/', app);
  return root;
}

/**
 * Auth off → the app itself, untouched. Auth on → a root app whose middleware
 * runs before everything in `app`, including the index route that inlines
 * live widget data.
 */
export function withAuth(app: Hono, cfg: AuthConfig | null): Hono {
  if (!cfg) return app;
  return cfg.mode === 'oidc' ? withOidcAuth(app, cfg) : withPasswordAuth(app, cfg);
}
