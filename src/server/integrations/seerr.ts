import type { SeerrPayload, SeerrRequest } from '../types';
import { normalizeBase, soft, TIMEOUT_MS } from './http';

export type SeerrConfig = {
  url?: string;
  apiKey?: string;
  max?: number | string;
};

// Seerr (v3.4.1, server/constants/media.ts) numbers MediaRequestStatus as
// PENDING=1, APPROVED=2, DECLINED=3, FAILED=4, COMPLETED=5. Anything else
// (older forks number these differently) degrades to 'unknown' rather than
// guessing a label.
const STATUS_BY_CODE: Record<number, SeerrRequest['status']> = {
  1: 'pending',
  2: 'approved',
  3: 'declined',
  4: 'failed',
  5: 'completed',
};
const STATUS_NAMES = new Set(Object.values(STATUS_BY_CODE));

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function count(value: unknown): number | null {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
}

function resolveMax(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return 5;
  return Math.min(20, Math.max(1, Math.round(n)));
}

// Validate the admin-configured base URL the way sitewatcher.ts validates its
// fetch target (http/https only, no embedded credentials). Private/LAN hosts
// stay allowed on purpose, like every other integration here.
function validatedBase(base: string): string | null {
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  url.search = '';
  url.hash = '';
  return url.href.replace(/\/$/, '');
}

// TMDB poster paths are relative ("/abc.jpg"); Seerr's own notifications
// build them on image.tmdb.org (server/entity/MediaRequest.ts). An already
// absolute URL is passed through untouched.
function posterUrl(value: unknown): string | null {
  const path = str(value);
  if (!path) return null;
  if (/^https?:\/\//i.test(path)) return path;
  return `https://image.tmdb.org/t/p/w185${path.startsWith('/') ? path : `/${path}`}`;
}

function requestStatus(raw: Record<string, unknown>): SeerrRequest['status'] {
  const code = count(raw.status);
  if (code !== null && STATUS_BY_CODE[code]) return STATUS_BY_CODE[code];
  const name = str(raw.status)?.toLowerCase();
  if (name && STATUS_NAMES.has(name as SeerrRequest['status'])) {
    return name as SeerrRequest['status'];
  }
  return 'unknown';
}

function mediaTypeOf(
  raw: Record<string, unknown>,
  media: Record<string, unknown> | null,
): SeerrRequest['mediaType'] {
  const value = str(raw.type) ?? str(media?.mediaType);
  const normalized = value?.toLowerCase();
  if (normalized === 'movie') return 'movie';
  if (normalized === 'tv') return 'tv';
  return 'unknown';
}

// Upstream derives displayName as username || plexUsername ||
// jellyfinUsername || email (User.ts setDisplayName), so displayName itself
// must never be read here: for a user with no username it IS their email.
// Fall through the same name fields minus the email fallback instead.
function requestedByOf(raw: Record<string, unknown>): string | null {
  const user = record(raw.requestedBy);
  if (!user) return null;
  return str(user.username) ?? str(user.plexUsername) ?? str(user.jellyfinUsername);
}

function pageInfoResults(body: Record<string, unknown>): number | null {
  const pageInfo = record(body.pageInfo);
  return count(pageInfo?.results) ?? count(pageInfo?.totalResults);
}

type MediaDetail = { title: string | null; posterUrl: string | null };

export async function getSeerrRequests(
  config: SeerrConfig,
): Promise<SeerrPayload | { error: string }> {
  const rawBase = normalizeBase(config.url);
  if (!rawBase) return { error: 'SEERR_URL not configured' };
  // Config records are arbitrary JSON (z.record(z.unknown())), so a
  // non-string apiKey must degrade to "not configured", never throw here
  // outside soft() and 500 the data route.
  const key = (typeof config.apiKey === 'string' ? config.apiKey.trim() : '') || null;
  if (!key) return { error: 'SEERR_API_KEY not configured' };
  const base = validatedBase(rawBase);
  if (!base) return { error: 'SEERR_URL is invalid' };

  async function fetchJson(path: string): Promise<unknown> {
    const res = await fetch(`${base}${path}`, {
      headers: { 'X-Api-Key': key as string, Accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`Seerr error: ${res.status}`);
    try {
      return await res.json();
    } catch {
      throw new Error('Seerr returned an invalid response');
    }
  }

  // The /request list joins media rows that carry only tmdbId/tvdbId and
  // mediaType (server/entity/Media.ts) — no title or poster. Those come from
  // the detail routes: GET /api/v1/movie/{tmdbId} -> { title, posterPath }
  // and GET /api/v1/tv/{tmdbId} -> { name, posterPath } (server/routes/tv.ts
  // treats :id as a TMDB id, not tvdbId). A failed detail lookup degrades to
  // a placeholder title for that row only, never a card error. Details are
  // deduped so two requests for the same title (e.g. seasons) fetch once.
  const detailCache = new Map<string, Promise<MediaDetail | null>>();
  function fetchDetail(
    type: SeerrRequest['mediaType'],
    tmdbId: number | null,
  ): Promise<MediaDetail | null> {
    if (tmdbId === null || (type !== 'movie' && type !== 'tv')) {
      return Promise.resolve(null);
    }
    const cacheKey = `${type}:${tmdbId}`;
    const cached = detailCache.get(cacheKey);
    if (cached) return cached;
    const pending = (async (): Promise<MediaDetail | null> => {
      try {
        const body = record(await fetchJson(`/api/v1/${type}/${tmdbId}`));
        if (!body) return null;
        return {
          title: str(body.title) ?? str(body.name),
          posterUrl: posterUrl(body.posterPath),
        };
      } catch {
        return null;
      }
    })();
    detailCache.set(cacheKey, pending);
    return pending;
  }

  return soft('Seerr', async () => {
    const take = resolveMax(config.max);
    const [recentSettled, pendingSettled] = await Promise.allSettled([
      fetchJson(`/api/v1/request?take=${take}&skip=0&sort=added&sortDirection=desc`),
      fetchJson('/api/v1/request?filter=pending&take=1&skip=0'),
    ]);

    if (recentSettled.status === 'rejected') throw recentSettled.reason;
    const recentBody = record(recentSettled.value);
    if (!recentBody) throw new Error('Seerr returned an invalid response');

    // Pending count is its own filtered query (pageInfo.results is the total
    // match count); if it fails the list still renders with pending: null.
    const pending =
      pendingSettled.status === 'fulfilled'
        ? pageInfoResults(record(pendingSettled.value) ?? {})
        : null;

    const entries = Array.isArray(recentBody.results) ? recentBody.results : [];
    const mapped = await Promise.all(
      entries.map(async (entry, index): Promise<SeerrRequest | null> => {
        const raw = record(entry);
        if (!raw) return null;
        const media = record(raw.media);
        const type = mediaTypeOf(raw, media);
        const tmdbId = count(media?.tmdbId);
        // Inline title/poster are not present in the v3.4.1 list payload;
        // read them anyway so a future/older shape that embeds them skips
        // the detail fetch.
        const inlineTitle =
          str(media?.title) ?? str(media?.name) ?? str(raw?.title) ?? str(raw?.name);
        const inlinePoster = posterUrl(media?.posterPath) ?? posterUrl(raw?.posterPath);
        const detail = inlineTitle && inlinePoster ? null : await fetchDetail(type, tmdbId);
        const fallbackTitle =
          type === 'tv' ? 'Unknown series' : type === 'movie' ? 'Unknown movie' : 'Unknown title';
        return {
          id: String(raw.id ?? `${type}:${tmdbId ?? 'unknown'}:${index}`),
          title: inlineTitle ?? detail?.title ?? fallbackTitle,
          mediaType: type,
          status: requestStatus(raw),
          requestedBy: requestedByOf(raw),
          requestedAt: str(raw.createdAt),
          posterUrl: inlinePoster ?? detail?.posterUrl ?? null,
        };
      }),
    );
    const requests = mapped.filter((r): r is SeerrRequest => r !== null);

    return { pending, total: pageInfoResults(recentBody), requests };
  });
}
