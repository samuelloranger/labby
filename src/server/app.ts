import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { type Context, Hono } from 'hono';
import { compress } from 'hono/compress';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import { crossSiteGuard } from './auth';
import {
  BackupRequestSchema,
  buildBackup,
  decryptBackup,
  RestoreSchema,
  unwrapRestoreBody,
} from './backup';
import { getConfigState, reloadConfig, saveThemeSettings } from './config/loader';
import { DensitySchema, LayoutSchema, sanitizeDashboard, ThemeSchema } from './config/schema';
import {
  clearMobileOrder,
  createIntegration,
  DB_PATH,
  db,
  deleteIntegration,
  getIntegration,
  getSetting,
  type IntegrationRow,
  listIntegrations,
  reorderIntegrations,
  reorderMobileIntegrations,
  replaceAllIntegrations,
  setSetting,
  updateIntegration,
} from './db';
import { readHealth } from './health';
import { type C411Config, getC411Avatar } from './integrations/c411';
import {
  containerLogs,
  type DockerConfig,
  isContainerId,
  isLogTail,
} from './integrations/docker-client';
import { type EmbyConfig, getEmbyImage } from './integrations/emby';
import { resolveFavicon } from './integrations/favicon';
import { type HomeAssistantConfig, listHomeAssistantEntities } from './integrations/homeassistant';
import { normalizeBase } from './integrations/http';
import { getJellyfinImage, type JellyfinConfig } from './integrations/jellyfin';
import { getPlexImage, type PlexConfig } from './integrations/plex';
import { INTEGRATIONS, type IntegrationType, integrationTypes } from './integrations/registry';
import { readShell, renderShell } from './shell';
import { hub } from './sse/hub';
import { MAX_REFRESH_SECONDS, refreshIntegration, startScheduler } from './sse/scheduler';

const app = new Hono();
app.use(compress());
app.use(crossSiteGuard());

const WEB_DIST = path.join(process.cwd(), 'src', 'web', 'dist');

// These two values are coupled: Bun closes a socket left idle for
// SSE_IDLE_TIMEOUT_SECONDS, and an idle SSE stream only writes on the
// keepalive. The timeout must stay above the keepalive, or every stream is
// dropped before its first ping and EventSource reconnects forever.
export const SSE_KEEPALIVE_MS = 15_000;
export const SSE_IDLE_TIMEOUT_SECONDS = 60;

function secretKeys(type: string): string[] {
  return (INTEGRATIONS[type as IntegrationType]?.fields ?? [])
    .filter((field) => field.secret)
    .map((field) => field.key);
}

function publicIntegration(row: IntegrationRow): IntegrationRow {
  const config = { ...row.config };
  for (const key of secretKeys(row.type)) delete config[key];
  return { ...row, config };
}

const hasText = (value: unknown) => typeof value === 'string' && value.trim() !== '';
// Anything stored counts, including a number written through the API.
const isStored = (value: unknown) => String(value ?? '').trim() !== '';

// A stored secret only ever goes to the URL it was saved for, so an edited URL needs
// each one typed again. Returns the fields still missing.
function secretsToRetype(
  existing: IntegrationRow,
  requestedType: string,
  config: Record<string, unknown>,
) {
  if (existing.type !== requestedType) return [];
  const base = (url: unknown) => normalizeBase(url as string | undefined);
  if (base(config.url) === base(existing.config.url)) return [];
  const fields = INTEGRATIONS[existing.type as IntegrationType]?.fields ?? [];
  return fields.filter(
    (field) => field.secret && isStored(existing.config[field.key]) && !hasText(config[field.key]),
  );
}

function preserveSecrets(
  existing: IntegrationRow,
  requestedType: string,
  config: Record<string, unknown>,
): Record<string, unknown> {
  if (existing.type !== requestedType) return config;
  const merged = { ...config };
  for (const key of secretKeys(existing.type)) {
    if ((typeof merged[key] !== 'string' || !merged[key].trim()) && key in existing.config) {
      merged[key] = existing.config[key];
    }
  }
  return merged;
}

app.use('*', async (c, next) => {
  if (c.req.path === '/' || c.req.path === '/index.html') {
    const html = await readShell();
    if (html) {
      // HTML must always revalidate so a new build's hashed assets are picked up
      // (assets themselves are immutable-cached in serveStatic).
      c.header('Cache-Control', 'no-cache');
      return c.html(renderShell(html));
    }
  }
  await next();
});

// Public even with login on (see PUBLIC_PATH in auth.ts), so it says which part
// is failing and nothing about the setup.
app.get('/healthz', async (c) => {
  const health = await readHealth();
  c.header('Cache-Control', 'no-store');
  return c.json(health, health.ok ? 200 : 503);
});

app.get('/api/config', (c) => {
  const state = getConfigState();
  if (!state.ok) return c.json({ error: state.error }, 500);
  return c.json(sanitizeDashboard(state.config));
});

app.get('/api/favicon', async (c) => {
  const url = c.req.query('url');
  if (!url) return c.json({ icon: null });
  return c.json(await resolveFavicon(url));
});

app.get('/api/integrations/types', (c) => c.json(integrationTypes()));

app.get('/api/integrations', (c) => c.json(listIntegrations().map(publicIntegration)));

app.post('/api/integrations', async (c) => {
  const { body: b, error, field } = await parseIntegrationBody(c);
  if (!b) return c.json({ error, ...(field ? { field } : {}) }, 400);
  if (nameTaken(b.name)) return duplicateNameResponse(c);
  let row: IntegrationRow;
  try {
    row = createIntegration({
      name: b.name,
      type: b.type,
      config: b.config ?? {},
      enabled: b.enabled ?? true,
      refreshSeconds: b.refreshSeconds ?? null,
    });
  } catch (e) {
    if (isDuplicateNameError(e)) return duplicateNameResponse(c);
    throw e;
  }
  startScheduler();
  return c.json(publicIntegration(row));
});

app.put('/api/integrations/:id', async (c) => {
  const { body: b, error, field } = await parseIntegrationBody(c);
  if (!b) return c.json({ error, ...(field ? { field } : {}) }, 400);
  const id = Number(c.req.param('id'));
  const existing = getIntegration(id);
  if (!existing) return c.json({ error: 'Not found' }, 404);
  if (nameTaken(b.name, id)) return duplicateNameResponse(c);
  const retype = secretsToRetype(existing, b.type, b.config ?? {});
  if (retype.length > 0) {
    const labels = retype.map((field) => field.label).join(' and the ');
    const error = `The URL changed, so enter the ${labels} again.`;
    return c.json({ error, field: retype[0].key }, 400);
  }
  let row: IntegrationRow | null;
  try {
    row = updateIntegration(id, {
      name: b.name,
      type: b.type,
      config: preserveSecrets(existing, b.type, b.config ?? {}),
      enabled: b.enabled ?? true,
      refreshSeconds: b.refreshSeconds ?? null,
    });
  } catch (e) {
    if (isDuplicateNameError(e)) return duplicateNameResponse(c);
    throw e;
  }
  startScheduler();
  return c.json(publicIntegration(row as IntegrationRow));
});

app.delete('/api/integrations/:id', (c) => {
  deleteIntegration(Number(c.req.param('id')));
  startScheduler();
  return c.json({ ok: true });
});

app.post('/api/integrations/reorder', async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = z.object({ ids: z.array(z.number().int()) }).safeParse(body);
  if (!parsed.success) return c.json({ error: 'Invalid reorder payload' }, 400);
  reorderIntegrations(parsed.data.ids);
  return c.json({ ok: true });
});

// Phone-only order (≤720px single column). Kept separate from the endpoint
// above so a mobile save can never rewrite the desktop `position` values.
app.post('/api/integrations/mobile-reorder', async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = z.object({ ids: z.array(z.number().int()) }).safeParse(body);
  if (!parsed.success) return c.json({ error: 'Invalid reorder payload' }, 400);
  reorderMobileIntegrations(parsed.data.ids);
  return c.json({ ok: true });
});

app.post('/api/integrations/mobile-reset', (c) => {
  clearMobileOrder();
  return c.json({ ok: true });
});

app.get('/api/integrations/:id/data', async (c) => {
  const row = getIntegration(Number(c.req.param('id')));
  if (!row) return c.json({ error: 'Not found' }, 404);
  const def = INTEGRATIONS[row.type as IntegrationType];
  if (!def) return c.json({ error: `Unknown integration type: ${row.type}` }, 400);
  return c.json(await def.fetch(row.config));
});

// Manual retry from a widget: poll now and publish the fresh payload to every
// SSE listener instead of waiting for the next scheduler tick.
app.post('/api/integrations/:id/refresh', async (c) => {
  const id = Number(c.req.param('id'));
  const row = getIntegration(id);
  if (!row) return c.json({ error: 'Not found' }, 404);
  if (!row.enabled) return c.json({ error: 'Integration is disabled' }, 409);
  await refreshIntegration(id);
  return c.json(hub.getSnapshot().get(`int:${id}`) ?? { error: 'Integration is not running' });
});

// Entity picker source for the Home Assistant form: lists HA entities for the
// typed { url, token }. When editing, the token field is blank by design
// (secrets are never returned to the browser), so a blank token plus { id } uses
// the stored one. The stored token is only ever sent to the stored URL: a
// changed URL needs a typed token. The token itself is never returned.
app.post('/api/integrations/homeassistant/entities', async (c) => {
  const body = (await c.req
    .json<{ url?: unknown; token?: unknown; id?: unknown }>()
    .catch(() => null)) as { url?: unknown; token?: unknown; id?: unknown } | null;
  if (!body || typeof body !== 'object') return c.json({ error: 'Invalid request' }, 400);

  let url = typeof body.url === 'string' ? body.url : '';
  let token = typeof body.token === 'string' ? body.token : '';

  if (!token.trim() && body.id !== undefined && body.id !== null && body.id !== '') {
    const id = Number(body.id);
    const row = Number.isInteger(id) ? getIntegration(id) : null;
    if (row?.type !== 'homeassistant') {
      return c.json({ error: 'Home Assistant integration not found' }, 404);
    }
    const stored = row.config as HomeAssistantConfig;
    const storedUrl = typeof stored.url === 'string' ? stored.url : '';
    if (url.trim() && normalizeBase(url) !== normalizeBase(storedUrl)) {
      return c.json(
        { error: 'The URL changed. Enter a token to load devices from the new URL.' },
        400,
      );
    }
    url = storedUrl;
    token = typeof stored.token === 'string' ? stored.token : '';
  }

  const result = await listHomeAssistantEntities({ url, token });
  if ('error' in result) {
    const status = /not configured|is invalid/.test(result.error) ? 400 : 502;
    return c.json(result, status);
  }
  return c.json(result);
});

app.post('/api/integrations/:id/action/:action', async (c) => {
  const row = getIntegration(Number(c.req.param('id')));
  if (!row) return c.json({ error: 'Not found' }, 404);
  const def = INTEGRATIONS[row.type as IntegrationType];
  const action = c.req.param('action');
  const fn = def?.actions?.[action];
  if (!fn) return c.json({ error: 'Unknown action' }, 400);
  const body = await c.req.json<{ args?: unknown }>().catch(() => ({ args: [] }));
  const args = body?.args ?? [];
  if (!Array.isArray(args)) return c.json({ error: 'args must be an array' }, 400);
  if (row.type === 'docker') {
    if (!isContainerId(args[0])) return c.json({ error: 'Invalid container id' }, 400);
    if (action === 'logs' && args[1] !== undefined && !isLogTail(args[1])) {
      return c.json({ error: 'Invalid tail' }, 400);
    }
  }
  const result = await fn(row.config, ...args);
  if (result && typeof result === 'object' && 'error' in result) return c.json(result, 502);
  await refreshIntegration(row.id).catch(() => {});
  return c.json({ ok: true });
});

app.get('/api/integrations/:id/c411-avatar', async (c) => {
  const row = getIntegration(Number(c.req.param('id')));
  if (row?.type !== 'c411') return c.json({ error: 'Not found' }, 404);
  const result = await getC411Avatar(row.config as C411Config);
  if ('error' in result) return c.json(result, 502);
  return new Response(result.body, {
    headers: {
      'Content-Type': result.headers.get('Content-Type')!,
      'Cache-Control': 'private, max-age=300',
      'X-Content-Type-Options': 'nosniff',
    },
  });
});

app.get('/api/integrations/:id/jellyfin-image/:itemId', async (c) => {
  const row = getIntegration(Number(c.req.param('id')));
  if (row?.type !== 'jellyfin') return c.json({ error: 'Not found' }, 404);
  const result = await getJellyfinImage(row.config as JellyfinConfig, c.req.param('itemId'));
  if ('error' in result) return c.json(result, 502);
  return new Response(result.body, {
    headers: {
      'Content-Type': result.headers.get('Content-Type') ?? 'image/jpeg',
      'Cache-Control': 'private, max-age=300',
    },
  });
});

app.get('/api/integrations/:id/emby-image/:itemId', async (c) => {
  const row = getIntegration(Number(c.req.param('id')));
  if (row?.type !== 'emby') return c.json({ error: 'Not found' }, 404);
  const result = await getEmbyImage(row.config as EmbyConfig, c.req.param('itemId'));
  if ('error' in result) return c.json(result, 502);
  return new Response(result.body, {
    headers: {
      'Content-Type': result.headers.get('Content-Type') ?? 'image/jpeg',
      'Cache-Control': 'private, max-age=300',
    },
  });
});
app.get('/api/integrations/:id/plex-image', async (c) => {
  const row = getIntegration(Number(c.req.param('id')));
  if (row?.type !== 'plex') return c.json({ error: 'Not found' }, 404);
  const imagePath = c.req.query('path') ?? '';
  const result = await getPlexImage(row.config as PlexConfig, imagePath);
  if ('error' in result) return c.json(result, 502);
  return new Response(result.body, {
    headers: {
      'Content-Type': result.headers.get('Content-Type') ?? 'image/jpeg',
      'Cache-Control': 'private, max-age=300',
    },
  });
});

app.get('/api/integrations/:id/logs/:containerId', async (c) => {
  const row = getIntegration(Number(c.req.param('id')));
  if (row?.type !== 'docker') return c.json({ error: 'Not found' }, 404);
  const containerId = c.req.param('containerId');
  if (!isContainerId(containerId)) return c.json({ error: 'Invalid container id' }, 400);
  const tail = Number(c.req.query('tail') ?? 200);
  if (!isLogTail(tail)) return c.json({ error: 'Invalid tail' }, 400);
  const result = await containerLogs(row.config as DockerConfig, containerId, tail);
  if ('error' in result) return c.json(result, 502);
  return c.json(result);
});

app.post('/api/theme', async (c) => {
  const body = await c.req.json<{
    theme?: string;
    layout?: string;
    density?: string;
    customCss?: string;
    motion?: boolean;
    glass?: boolean;
  }>();
  const updates: Parameters<typeof saveThemeSettings>[0] = {};

  if (body.theme !== undefined) {
    const parsed = ThemeSchema.safeParse(body.theme);
    if (!parsed.success) {
      return c.json({ error: 'Invalid theme' }, 400);
    }
    updates.default = parsed.data;
  }
  if (body.layout !== undefined) {
    const parsed = LayoutSchema.safeParse(body.layout);
    if (!parsed.success) {
      return c.json({ error: 'Invalid layout' }, 400);
    }
    updates.layout = parsed.data;
  }
  if (body.density !== undefined) {
    const parsed = DensitySchema.safeParse(body.density);
    if (!parsed.success) {
      return c.json({ error: 'Invalid density' }, 400);
    }
    updates.density = parsed.data;
  }
  if (body.customCss !== undefined) {
    updates.customCss = body.customCss;
  }
  if (body.motion !== undefined) {
    if (typeof body.motion !== 'boolean') {
      return c.json({ error: 'Invalid motion' }, 400);
    }
    updates.motion = body.motion;
  }
  if (body.glass !== undefined) {
    if (typeof body.glass !== 'boolean') {
      return c.json({ error: 'Invalid glass' }, 400);
    }
    updates.glass = body.glass;
  }

  await saveThemeSettings(updates);
  return c.json({ ok: true });
});

app.get('/api/stream', (c) =>
  streamSSE(c, async (stream) => {
    const snapshot = hub.getSnapshot();
    for (const [channel, data] of snapshot) {
      try {
        await stream.writeSSE({ event: channel, data: JSON.stringify(data) });
      } catch {
        return; // client disconnected mid-replay
      }
    }

    // Writes to a closed stream reject; swallow so a disconnected client never
    // produces an unhandled rejection.
    const unsub = hub.subscribe((msg) => {
      stream.writeSSE({ event: msg.channel, data: JSON.stringify(msg.data) }).catch(() => {});
    });

    const keepalive = setInterval(() => {
      stream.write(': ping\n\n').catch(() => {});
    }, SSE_KEEPALIVE_MS);

    let resolve: () => void;
    const abortPromise = new Promise<void>((r) => {
      resolve = r;
    });

    stream.onAbort(() => {
      clearInterval(keepalive);
      unsub();
      resolve();
    });

    await abortPromise;
  }),
);

async function serveStatic(c: Context) {
  // Resolve under WEB_DIST and reject anything that escapes it via `../` traversal.
  const resolved = path.resolve(WEB_DIST, `.${c.req.path}`);
  if (resolved !== WEB_DIST && !resolved.startsWith(WEB_DIST + path.sep)) {
    return c.notFound();
  }
  const file = Bun.file(resolved);
  if (!(await file.exists())) return c.notFound();
  // Set an explicit Content-Type — c.body() does not infer it, and browsers
  // reject JS modules / CSS served without the correct MIME type.
  c.header('Content-Type', file.type || 'application/octet-stream');
  if (c.req.path === '/sw.js' || c.req.path === '/manifest.webmanifest') {
    c.header('Cache-Control', 'no-cache');
  } else {
    c.header('Cache-Control', 'public, max-age=31536000, immutable');
  }
  return c.body(file.stream());
}

app.get('/assets/*', serveStatic);
app.get('/icons/*', serveStatic);
app.get('/fonts/*', serveStatic);
app.get('/manifest.webmanifest', serveStatic);
app.get('/sw.js', serveStatic);

// --- backup / restore ---
app.post('/api/backup', async (c) => {
  const request = BackupRequestSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!request.success) {
    return c.json({ error: 'Invalid backup request' }, 400);
  }
  const dashboardRaw = getSetting('dashboard');
  let dashboard: unknown = null;
  if (dashboardRaw) {
    try {
      dashboard = JSON.parse(dashboardRaw);
    } catch {
      dashboard = null; // corrupt row — export best-effort rather than 500
    }
  }
  const exportedAt = new Date().toISOString();
  const method = request.data.method ?? 'instance-key';
  const built = buildBackup({
    dashboard,
    integrations: listIntegrations(),
    exportedAt,
    method,
    ...(request.data.passphrase !== undefined ? { passphrase: request.data.passphrase } : {}),
  });
  if (!built.ok) {
    return c.json({ error: built.error }, built.code === 'missing_instance_key' ? 500 : 400);
  }
  const backupDir = path.join(path.dirname(DB_PATH), 'backups');
  const filename = `labby-backup-${exportedAt.replace(/[:.]/g, '-')}.json`;
  const finalPath = path.join(backupDir, filename);
  const tempPath = `${finalPath}.tmp`;
  try {
    await mkdir(backupDir, { recursive: true });
    await writeFile(tempPath, JSON.stringify(built.payload, null, 2), {
      encoding: 'utf8',
      mode: 0o600,
    });
    await rename(tempPath, finalPath);
    return c.json({ path: path.relative(process.cwd(), finalPath), method });
  } catch {
    await unlink(tempPath).catch(() => {});
    return c.json({ error: 'Failed to write backup' }, 500);
  }
});

const INTEGRATION_TYPES = Object.keys(INTEGRATIONS) as [IntegrationType, ...IntegrationType[]];

// refreshSeconds feeds setInterval: 0, negatives, non-integers and values past
// the timer limit would spin the scheduler.
const RefreshSecondsSchema = z
  .number()
  .int({ error: 'Refresh must be a whole number of seconds' })
  .min(1, { error: 'Refresh must be at least 1 second' })
  .max(MAX_REFRESH_SECONDS, { error: `Refresh must be at most ${MAX_REFRESH_SECONDS} seconds` });

const IntegrationBodySchema = z.object({
  name: z.string().min(1, { error: 'Name is required' }),
  type: z.enum(INTEGRATION_TYPES),
  config: z.record(z.string(), z.unknown()).optional(),
  enabled: z.boolean().optional(),
  refreshSeconds: RefreshSecondsSchema.nullable().optional(),
});

async function parseIntegrationBody(c: Context) {
  const parsed = IntegrationBodySchema.safeParse(await c.req.json().catch(() => null));
  if (parsed.success) return { body: parsed.data };
  const issue = parsed.error.issues[0];
  // Name the offending field so the form can pin the error on it instead of
  // showing a bare message: top-level keys as-is, config keys unwrapped.
  const [head, tail] = issue?.path ?? [];
  const field =
    head === 'config' && typeof tail === 'string'
      ? tail
      : typeof head === 'string'
        ? head
        : undefined;
  return { body: undefined, error: issue?.message ?? 'Invalid integration payload', field };
}

// integrations.name is UNIQUE; surface a clash as a clean 409 on the name
// field rather than letting the SQLite constraint bubble up as a 500.
function nameTaken(name: string, excludeId?: number): boolean {
  return listIntegrations().some((r) => r.name === name && r.id !== excludeId);
}

function isDuplicateNameError(e: unknown): boolean {
  return e instanceof Error && e.message.includes('UNIQUE constraint failed: integrations.name');
}

function duplicateNameResponse(c: Context) {
  return c.json({ error: 'An integration with this name already exists', field: 'name' }, 409);
}

// A rejected restore is a wrong file, not a server fault: answer with plain copy
// instead of the schema validator's internal text.
function invalidBackupMessage(backup: unknown): string {
  if (typeof backup !== 'object' || backup === null || Array.isArray(backup)) {
    return "This file isn't a Labby backup (expected a JSON object)";
  }
  const version = (backup as { version?: unknown }).version;
  if (version !== 1 && version !== 2) {
    return "This file isn't a Labby backup (missing or unknown version)";
  }
  return "This file isn't a Labby backup (invalid or incomplete backup)";
}

app.post('/api/restore', async (c) => {
  const raw = await c.req.json().catch(() => undefined);
  if (raw === undefined) {
    return c.json({ error: "This file isn't a Labby backup (not valid JSON)" }, 400);
  }
  const unwrapped = unwrapRestoreBody(raw);
  if (!unwrapped.ok) return c.json({ error: unwrapped.error }, 400);
  const parsed = RestoreSchema.safeParse(unwrapped.backup);
  if (!parsed.success) {
    return c.json({ error: invalidBackupMessage(unwrapped.backup) }, 400);
  }
  const decrypted = decryptBackup(parsed.data, unwrapped.passphrase);
  if (!decrypted.ok) {
    return c.json({ error: decrypted.error, code: decrypted.code }, 400);
  }
  const { dashboard, integrations } = decrypted;
  // Atomic: integrations + dashboard land together or not at all, so a crash
  // mid-restore can't leave a half-applied (split-brain) state.
  db.transaction(() => {
    replaceAllIntegrations(integrations);
    if (dashboard) setSetting('dashboard', JSON.stringify(dashboard, null, 2));
  })();
  await reloadConfig();
  startScheduler();
  return c.json({ ok: true, method: decrypted.method });
});

// Unknown API paths must not fall through to the SPA shell (a 200 HTML page
// reads as "endpoint exists" to the web app).
app.all('/api/*', (c) => c.json({ error: 'Not found' }, 404));

app.get('*', async (c) => {
  const html = await readShell();
  if (!html) return c.text('Labby frontend not built. Run: bun run build', 503);
  c.header('Cache-Control', 'no-cache');
  return c.html(renderShell(html));
});

export { app };
