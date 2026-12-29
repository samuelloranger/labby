import { z } from 'zod';
import type { JellyfinPayload, RecentMediaPayload } from '../types';
import { normalizeBase, num, readJson, soft, TIMEOUT_MS, text } from './http';
import { normalizeMediaSessions, SessionsSchema } from './media-sessions';
import { groupSeasons, RECENT_FETCH, type RecentCandidate } from './recent';

export type JellyfinConfig = { url?: string; apiKey?: string };

const ItemsSchema = z.object({
  Items: z.array(
    z.object({
      Id: z.string(),
      Type: z.string(),
      Name: text,
      SeriesName: text,
      SeriesId: text,
      SeriesPrimaryImageTag: text,
      ParentIndexNumber: num,
      IndexNumber: num,
      ProductionYear: num,
      DateCreated: text,
      ImageTags: z.record(z.string(), z.unknown()).nullish(),
    }),
  ),
});

// Jellyfin 12 disabled the legacy bare `X-Emby-Token` header by default; auth
// now goes through the standard Authorization header with the MediaBrowser
// scheme (https://jellyfin.org/posts/jellyfin-release-12.0/).
function authHeader(key: string): string {
  return `MediaBrowser Token="${key}", Client="labby", Device="labby", DeviceId="labby-server", Version="1.0"`;
}

export async function getJellyfinSessions(
  config: JellyfinConfig,
): Promise<JellyfinPayload | { error: string }> {
  const base = normalizeBase(config.url);
  const key = config.apiKey ?? null;
  if (!base) return { error: 'JELLYFIN_URL not configured' };
  if (!key) return { error: 'JELLYFIN_API_KEY not configured' };

  return soft('Jellyfin', async () => {
    const res = await fetch(`${base}/Sessions`, {
      headers: {
        Authorization: authHeader(key),
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return { error: `Jellyfin error: ${res.status}` };

    const raw = await readJson(res, 'Jellyfin', SessionsSchema);
    const sessions = normalizeMediaSessions(raw, '/api/jellyfin/image/');
    return { sessions, playing: sessions.length };
  });
}

export async function getJellyfinRecent(
  config: JellyfinConfig,
): Promise<RecentMediaPayload | { error: string }> {
  const base = normalizeBase(config.url);
  const key = config.apiKey ?? null;
  if (!base) return { error: 'JELLYFIN_URL not configured' };
  if (!key) return { error: 'JELLYFIN_API_KEY not configured' };

  return soft('Jellyfin', async () => {
    const params = new URLSearchParams({
      recursive: 'true',
      includeItemTypes: 'Movie,Episode',
      sortBy: 'DateCreated',
      sortOrder: 'Descending',
      limit: String(RECENT_FETCH),
      fields: 'DateCreated',
    });
    const res = await fetch(`${base}/Items?${params}`, {
      headers: { Authorization: authHeader(key), Accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return { error: `Jellyfin error: ${res.status}` };

    const body = await readJson(res, 'Jellyfin', ItemsSchema);
    const items: RecentCandidate[] = body.Items.flatMap((item) => {
      const id = item.Id;
      const kind = item.Type === 'Movie' ? 'movie' : item.Type === 'Episode' ? 'tv' : null;
      if (!id || !kind) return [];
      const episode =
        item.ParentIndexNumber != null && item.IndexNumber != null
          ? `S${String(item.ParentIndexNumber).padStart(2, '0')}E${String(item.IndexNumber).padStart(2, '0')}`
          : '';
      const name = item.Name ?? 'Unknown';
      const seriesKey = item.SeriesId ?? item.SeriesName;
      const season =
        kind === 'tv' && seriesKey != null && item.ParentIndexNumber != null
          ? {
              key: `${seriesKey}:${item.ParentIndexNumber}`,
              label: `S${String(item.ParentIndexNumber).padStart(2, '0')}`,
            }
          : undefined;
      const added = Date.parse(item.DateCreated ?? '');
      // Episodes use the series poster when the series has one, else their own still.
      const posterId =
        kind === 'tv' && item.SeriesId && item.SeriesPrimaryImageTag
          ? item.SeriesId
          : item.ImageTags?.Primary
            ? id
            : null;
      return [
        {
          id,
          kind,
          title: kind === 'tv' ? (item.SeriesName ?? name) : name,
          subtitle:
            kind === 'tv'
              ? [episode, name].filter(Boolean).join(' · ')
              : item.ProductionYear
                ? String(item.ProductionYear)
                : '',
          addedAt: Number.isNaN(added) ? '' : new Date(added).toISOString(),
          posterUrl: posterId ? `/api/jellyfin/image/${encodeURIComponent(posterId)}` : undefined,
          season,
        },
      ];
    });
    return { items: groupSeasons(items) };
  });
}

/**
 * Fetches a Jellyfin item's primary image server-side (with the API key) so the
 * browser can render it without ever seeing the token. Returns the upstream
 * Response for the route to stream back.
 */
export async function getJellyfinImage(
  config: JellyfinConfig,
  itemId: string,
): Promise<Response | { error: string }> {
  const base = normalizeBase(config.url);
  const key = config.apiKey ?? null;
  if (!base) return { error: 'JELLYFIN_URL not configured' };
  if (!key) return { error: 'JELLYFIN_API_KEY not configured' };

  try {
    const res = await fetch(
      `${base}/Items/${encodeURIComponent(itemId)}/Images/Primary?maxHeight=240`,
      {
        headers: { Authorization: authHeader(key) },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      },
    );
    if (!res.ok) return { error: `Jellyfin image error: ${res.status}` };
    return res;
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'Jellyfin image failed' };
  }
}
