import { z } from 'zod';
import type { DownloadsPayload, Torrent } from '../types';
import { num, parseShape, readJson, soft, TIMEOUT_MS, text } from './http';

export type TransmissionConfig = { url?: string; user?: string; pass?: string };

// `arguments` is checked per method: a failed call carries only the reason.
const RpcSchema = z.object({ result: z.string(), arguments: z.unknown().optional() });

const TorrentGetSchema = z.object({
  arguments: z.object({
    torrents: z.array(
      z.object({
        name: z.string(),
        status: z.number(),
        percentDone: z.number(),
        rateDownload: num,
        rateUpload: num,
        eta: num,
        uploadRatio: num,
        hashString: text,
        id: num,
      }),
    ),
  }),
});

type RawTorrent = z.output<typeof TorrentGetSchema>['arguments']['torrents'][number];

let sessionId: string | null = null;

async function transmissionRpc(
  config: TransmissionConfig,
  method: string,
  arguments_: Record<string, unknown> = {},
): Promise<z.output<typeof RpcSchema>> {
  const url = typeof config.url === 'string' && config.url ? config.url : null;
  if (!url) throw new Error('TRANSMISSION_URL not configured');

  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (sessionId) headers['X-Transmission-Session-Id'] = sessionId;

  const user = config.user;
  const pass = config.pass;
  if (user && pass) {
    headers.Authorization = `Basic ${btoa(`${user}:${pass}`)}`;
  }

  const body = JSON.stringify({ method, arguments: arguments_ });

  let res = await fetch(url, {
    method: 'POST',
    headers,
    body,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });

  if (res.status === 409) {
    sessionId = res.headers.get('X-Transmission-Session-Id');
    if (!sessionId) throw new Error('Transmission session handshake failed');
    headers['X-Transmission-Session-Id'] = sessionId;
    res = await fetch(url, {
      method: 'POST',
      headers,
      body,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  }

  if (!res.ok) throw new Error(`Transmission RPC error: ${res.status}`);
  const json = await readJson(res, 'Transmission', RpcSchema);
  if (json.result !== 'success') {
    throw new Error(json.result || 'Transmission RPC failed');
  }
  return json;
}

const STATUS_MAP: Record<number, string> = {
  0: 'stopped',
  1: 'check',
  2: 'check',
  3: 'queued',
  4: 'downloading',
  5: 'seeding',
  6: 'seeding',
};

function normalizeTorrent(t: RawTorrent): Torrent {
  const percent = t.percentDone * 100;
  return {
    name: t.name,
    progress: Math.round(percent * 10) / 10,
    dlSpeed: t.rateDownload ?? 0,
    upSpeed: t.rateUpload ?? 0,
    state: STATUS_MAP[t.status] ?? 'unknown',
    hash: String(t.hashString ?? t.id ?? ''),
    eta: t.eta ?? null,
    ratio: t.uploadRatio ?? null,
  };
}

export async function getTransmissionTorrents(
  config: TransmissionConfig,
): Promise<DownloadsPayload | { error: string }> {
  if (!config.url) return { error: 'TRANSMISSION_URL not configured' };

  return soft('Transmission', async () => {
    const json = await transmissionRpc(config, 'torrent-get', {
      fields: [
        'id',
        'name',
        'status',
        'percentDone',
        'rateDownload',
        'rateUpload',
        'eta',
        'uploadRatio',
        'hashString',
      ],
    });
    const raw = parseShape(json, 'Transmission', TorrentGetSchema).arguments.torrents;
    const torrents = raw.map(normalizeTorrent);
    const aggregateDlSpeed = torrents.reduce((s, t) => s + t.dlSpeed, 0);
    const aggregateUpSpeed = torrents.reduce((s, t) => s + t.upSpeed, 0);
    return { torrents, aggregateDlSpeed, aggregateUpSpeed };
  });
}

export async function transmissionAction(
  config: TransmissionConfig,
  hash: string,
  action: 'pause' | 'resume',
): Promise<{ ok: true } | { error: string }> {
  if (!config.url) return { error: 'TRANSMISSION_URL not configured' };

  const method = action === 'pause' ? 'torrent-stop' : 'torrent-start';
  try {
    await transmissionRpc(config, method, { ids: [hash] });
    return { ok: true };
  } catch (err) {
    return { error: err instanceof Error ? err.message : `Transmission ${action} failed` };
  }
}
