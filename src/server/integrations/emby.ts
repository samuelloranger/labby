import type { EmbyPayload } from '../types';
import { normalizeBase, readJson, soft, TIMEOUT_MS } from './http';
import { normalizeMediaSessions, SessionsSchema } from './media-sessions';

export type EmbyConfig = { url?: string; apiKey?: string };

export async function getEmbySessions(
  config: EmbyConfig,
): Promise<EmbyPayload | { error: string }> {
  const base = normalizeBase(config.url);
  const key = config.apiKey ?? null;
  if (!base) return { error: 'EMBY_URL not configured' };
  if (!key) return { error: 'EMBY_API_KEY not configured' };

  return soft('Emby', async () => {
    const res = await fetch(`${base}/Sessions`, {
      headers: { 'X-Emby-Token': key, Accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return { error: `Emby error: ${res.status}` };

    const raw = await readJson(res, 'Emby', SessionsSchema);
    const sessions = normalizeMediaSessions(raw, '/api/emby/image/');
    return { sessions, playing: sessions.length };
  });
}

/**
 * Fetches an Emby item's primary image server-side (with the API key) so the
 * browser renders it without seeing the token. Returns the upstream Response.
 */
export async function getEmbyImage(
  config: EmbyConfig,
  itemId: string,
): Promise<Response | { error: string }> {
  const base = normalizeBase(config.url);
  const key = config.apiKey ?? null;
  if (!base) return { error: 'EMBY_URL not configured' };
  if (!key) return { error: 'EMBY_API_KEY not configured' };

  try {
    const res = await fetch(
      `${base}/Items/${encodeURIComponent(itemId)}/Images/Primary?maxHeight=120`,
      { headers: { 'X-Emby-Token': key }, signal: AbortSignal.timeout(TIMEOUT_MS) },
    );
    if (!res.ok) return { error: `Emby image error: ${res.status}` };
    return res;
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'Emby image failed' };
  }
}
