import { z } from 'zod';
import type { DownloadsPayload, Torrent } from '../types';
import { normalizeBase, num, readJson, soft, TIMEOUT_MS } from './http';

export type QbitConfig = { url?: string; user?: string; pass?: string };

const TorrentListSchema = z.array(
  z.object({
    hash: z.string(),
    name: z.string(),
    state: z.string(),
    progress: z.number(),
    dlspeed: num,
    upspeed: num,
    eta: num,
    ratio: num,
  }),
);

// A login belongs to the server and credentials it came from, never to another.
let session: { key: string; sid: string } | null = null;
const sessionKey = (c: QbitConfig) => JSON.stringify([normalizeBase(c.url), c.user, c.pass]);
const cachedSid = (c: QbitConfig) => (session?.key === sessionKey(c) ? session.sid : null);

async function login(config: QbitConfig): Promise<boolean> {
  const base = normalizeBase(config.url);
  if (!base) return false;
  const user = config.user ?? '';
  const pass = config.pass ?? '';
  const body = new URLSearchParams({ username: user, password: pass });
  const res = await fetch(`${base}/api/v2/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) return false;
  // Bun/undici expose Set-Cookie via getSetCookie(); fall back to get() for
  // runtimes that join headers (this runs server-side, so Set-Cookie is visible).
  const setCookie =
    typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie().join('; ')
      : (res.headers.get('set-cookie') ?? '');
  const match = setCookie.match(/SID=([^;]+)/);
  const sid = match?.[1] ?? null;
  session = sid ? { key: sessionKey(config), sid } : null;
  // Auth-bypass setups return "Ok." with no cookie and need none.
  return sid !== null || (await res.text()) === 'Ok.';
}

async function qbitFetch(config: QbitConfig, path: string, init?: RequestInit): Promise<Response> {
  const base = normalizeBase(config.url);
  if (!base) throw new Error('QBIT_URL not configured');

  const headers = new Headers(init?.headers);
  const known = cachedSid(config);
  if (known) headers.set('Cookie', `SID=${known}`);

  let res = await fetch(`${base}${path}`, {
    ...init,
    headers,
    signal: init?.signal ?? AbortSignal.timeout(TIMEOUT_MS),
  });

  if (res.status === 403) {
    const ok = await login(config);
    if (!ok) throw new Error('qBittorrent auth failed');
    const fresh = cachedSid(config);
    if (fresh) headers.set('Cookie', `SID=${fresh}`);
    else headers.delete('Cookie');
    res = await fetch(`${base}${path}`, {
      ...init,
      headers,
      signal: init?.signal ?? AbortSignal.timeout(TIMEOUT_MS),
    });
  }

  return res;
}

function normalizeTorrent(t: z.output<typeof TorrentListSchema>[number]): Torrent {
  return {
    name: t.name,
    progress: Math.round(t.progress * 1000) / 10,
    dlSpeed: t.dlspeed ?? 0,
    upSpeed: t.upspeed ?? 0,
    state: t.state,
    hash: t.hash,
    eta: t.eta ?? null,
    ratio: t.ratio ?? null,
  };
}

export async function getQBittorrentTorrents(
  config: QbitConfig,
): Promise<DownloadsPayload | { error: string }> {
  const base = normalizeBase(config.url);
  if (!base) return { error: 'QBIT_URL not configured' };

  return soft('qBittorrent', async () => {
    // qbitFetch lazily logs in on a 403, so no proactive login is needed and a
    // still-valid SID is reused across polls instead of re-authenticating each tick.
    const res = await qbitFetch(config, '/api/v2/torrents/info');
    if (!res.ok) return { error: `qBittorrent error: ${res.status}` };
    const raw = await readJson(res, 'qBittorrent', TorrentListSchema);
    const torrents = raw.map(normalizeTorrent);
    const aggregateDlSpeed = torrents.reduce((s, t) => s + t.dlSpeed, 0);
    const aggregateUpSpeed = torrents.reduce((s, t) => s + t.upSpeed, 0);
    return { torrents, aggregateDlSpeed, aggregateUpSpeed };
  });
}

export async function qbittorrentAction(
  config: QbitConfig,
  hash: string,
  action: 'pause' | 'resume',
): Promise<{ ok: true } | { error: string }> {
  const base = normalizeBase(config.url);
  if (!base) return { error: 'QBIT_URL not configured' };

  const endpoints = action === 'pause' ? ['stop', 'pause'] : ['start', 'resume'];

  try {
    for (const ep of endpoints) {
      // qBittorrent reads `hashes` from the form body; sending it as a query
      // param returns 400 on 5.x (and is ignored elsewhere).
      const res = await qbitFetch(config, `/api/v2/torrents/${ep}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ hashes: hash }),
      });
      if (res.ok) return { ok: true };
    }
    return { error: `qBittorrent ${action} failed` };
  } catch (err) {
    return { error: err instanceof Error ? err.message : `qBittorrent ${action} failed` };
  }
}
