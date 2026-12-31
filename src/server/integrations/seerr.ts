import { z } from 'zod';
import type { SeerrPayload, SeerrRequest } from '../types';
import { normalizeBase, readJson, scalar, soft, TIMEOUT_MS, text } from './http';

export type SeerrConfig = {
  url?: string;
  apiKey?: string;
  max?: number | string;
  allowApprove?: boolean;
};

// Upstream Permission bits (server/lib/permissions.ts, v3.4.1): ADMIN=2
// bypasses every check in hasPermission(), MANAGE_REQUESTS=16 gates the
// POST /api/v1/request/:requestId/approve route.
const PERMISSION_ADMIN = 2;
const PERMISSION_MANAGE_REQUESTS = 16;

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
// absolute URL is passed through only when it is on that same host: any
// other absolute URL is dropped so a compromised/forked upstream cannot
// make viewers' browsers load third-party (or plain-http) poster URLs.
function posterUrl(value: unknown): string | null {
  const path = str(value);
  if (!path) return null;
  if (/^https?:\/\//i.test(path)) {
    return /^https:\/\/image\.tmdb\.org\//i.test(path) ? path : null;
  }
  return `https://image.tmdb.org/t/p/w185${path.startsWith('/') ? path : `/${path}`}`;
}

// Only scalar upstream ids are usable as row keys: stringifying an object
// would collapse distinct rows onto "[object Object]". Anything else falls
// back to the synthetic id, which can never pass the approve action's
// positive-integer check.
function requestId(rawId: unknown, synthetic: string): string {
  if (typeof rawId === 'number' && Number.isFinite(rawId)) return String(rawId);
  return str(rawId) ?? synthetic;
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

// The request list always carries a results array; pageInfo is exercised
// defensively because older/simpler responses may omit the count envelope.
const RequestListSchema = z.object({
  pageInfo: z
    .object({
      results: scalar,
      totalResults: scalar,
    })
    .nullish(),
  results: z.array(z.unknown()),
});

const AuthMeSchema = z.object({ permissions: scalar });

const DetailSchema = z.object({
  title: text,
  name: text,
  posterPath: text,
});

function pageInfoResults(body: z.output<typeof RequestListSchema>): number | null {
  return count(body.pageInfo?.results) ?? count(body.pageInfo?.totalResults);
}

// Shared config resolution for the read flow and the approve action.
// Config records are arbitrary JSON (z.record(z.unknown())), so a non-string
// url/apiKey must degrade to "not configured", never throw here outside
// soft() and 500 the route.
function resolveConfig(config: SeerrConfig): { base: string; key: string } | { error: string } {
  const rawBase = normalizeBase(config.url);
  if (!rawBase) return { error: 'SEERR_URL not configured' };
  const key = (typeof config.apiKey === 'string' ? config.apiKey.trim() : '') || null;
  if (!key) return { error: 'SEERR_API_KEY not configured' };
  const base = validatedBase(rawBase);
  if (!base) return { error: 'SEERR_URL is invalid' };
  return { base, key };
}

// Seerr has no standalone per-request page; its own request-card title links
// to /movie/{tmdbId} or /tv/{tmdbId}, and the detail pages open the manage
// slide-over (that title's requests, approve/decline) when ?manage=1 is
// present. Build that link from the validated base only — never from raw
// upstream text — and only for a real movie/tv with a usable TMDB id.
function requestLink(
  base: string,
  type: SeerrRequest['mediaType'],
  tmdbId: number | null,
): string | null {
  if (type !== 'movie' && type !== 'tv') return null;
  if (tmdbId === null || !Number.isInteger(tmdbId) || tmdbId <= 0) return null;
  return `${base}/${type}/${tmdbId}?manage=1`;
}

// Positive-integer request ids only, whether the widget sends the id as a
// string (payload ids are strings) or a number. Anything else is refused
// before it can reach the upstream URL path.
function approveId(value: unknown): number | null {
  const n =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^\d+$/.test(value.trim())
        ? Number(value.trim())
        : NaN;
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

type MediaDetail = { title: string | null; posterUrl: string | null };

// Titles/posters are static per TMDB id, so detail lookups are cached
// across polls (same TTL pattern as registry.ts cachedRecent). The key
// includes the validated base, so different instances never share entries,
// and only successful lookups are cached — a failed one retries next poll.
const DETAIL_TTL_MS = 5 * 60_000;
const DETAIL_CACHE_MAX = 200;
const detailCache = new Map<string, { at: number; value: MediaDetail }>();

export async function getSeerrRequests(
  config: SeerrConfig,
): Promise<SeerrPayload | { error: string }> {
  const resolved = resolveConfig(config);
  if ('error' in resolved) return resolved;
  const { base, key } = resolved;

  async function fetchJson<S extends z.ZodType>(path: string, schema: S): Promise<z.output<S>> {
    const res = await fetch(`${base}${path}`, {
      headers: { 'X-Api-Key': key, Accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`Seerr error: ${res.status}`);
    return readJson(res, 'Seerr', schema);
  }

  // The /request list joins media rows that carry only tmdbId/tvdbId and
  // mediaType (server/entity/Media.ts) — no title or poster. Those come from
  // the detail routes: GET /api/v1/movie/{tmdbId} -> { title, posterPath }
  // and GET /api/v1/tv/{tmdbId} -> { name, posterPath } (server/routes/tv.ts
  // treats :id as a TMDB id, not tvdbId). A failed detail lookup degrades to
  // a placeholder title for that row only, never a card error. Details are
  // deduped within a poll so two requests for the same title (e.g. seasons)
  // fetch once, and successful lookups are reused across polls via the
  // module-level detailCache above.
  const detailInflight = new Map<string, Promise<MediaDetail | null>>();
  function fetchDetail(
    type: SeerrRequest['mediaType'],
    tmdbId: number | null,
  ): Promise<MediaDetail | null> {
    if (
      (type !== 'movie' && type !== 'tv') ||
      tmdbId === null ||
      !Number.isSafeInteger(tmdbId) ||
      tmdbId <= 0
    ) {
      return Promise.resolve(null);
    }
    const cacheKey = `${base}|${type}:${tmdbId}`;
    const hit = detailCache.get(cacheKey);
    if (hit && Date.now() - hit.at < DETAIL_TTL_MS) return Promise.resolve(hit.value);
    if (hit) detailCache.delete(cacheKey);
    const inflight = detailInflight.get(cacheKey);
    if (inflight) return inflight;
    const pending = (async (): Promise<MediaDetail | null> => {
      try {
        const body = await fetchJson(`/api/v1/${type}/${tmdbId}`, DetailSchema);
        return {
          title: str(body.title) ?? str(body.name),
          posterUrl: posterUrl(body.posterPath),
        };
      } catch {
        return null;
      }
    })();
    detailInflight.set(cacheKey, pending);
    void pending.then((value) => {
      if (value === null) return;
      while (detailCache.size >= DETAIL_CACHE_MAX) {
        const oldest = detailCache.keys().next().value;
        if (oldest === undefined) break;
        detailCache.delete(oldest);
      }
      detailCache.set(cacheKey, { at: Date.now(), value });
    });
    return pending;
  }

  return soft('Seerr', async () => {
    const take = resolveMax(config.max);
    // Quick-approve is a two-layer gate: the admin must opt this instance in
    // (allowApprove) AND the API key's account must actually hold the
    // permission. With the setting off, auth/me is not called at all.
    const allowApprove = config.allowApprove === true;
    const [recentSettled, pendingSettled, meSettled] = await Promise.allSettled([
      fetchJson(
        `/api/v1/request?take=${take}&skip=0&sort=added&sortDirection=desc`,
        RequestListSchema,
      ),
      fetchJson('/api/v1/request?filter=pending&take=1&skip=0', RequestListSchema),
      allowApprove ? fetchJson('/api/v1/auth/me', AuthMeSchema) : Promise.resolve(null),
    ]);

    if (recentSettled.status === 'rejected') throw recentSettled.reason;
    const recentBody = recentSettled.value;

    // Pending count is its own filtered query (pageInfo.results is the total
    // match count); if it fails the list still renders with pending: null.
    const pending =
      pendingSettled.status === 'fulfilled' && pendingSettled.value !== null
        ? pageInfoResults(pendingSettled.value)
        : null;

    // Fail closed: a failed auth/me, or a missing/non-numeric permissions
    // field, only ever hides the button — the list still renders. Upstream
    // hasPermission() lets ADMIN bypass, so bit 2 alone is enough, as is
    // MANAGE_REQUESTS (the bit the approve route itself requires).
    let canApprove = false;
    if (allowApprove && meSettled.status === 'fulfilled' && meSettled.value !== null) {
      const permissions = meSettled.value.permissions;
      if (typeof permissions === 'number' && Number.isInteger(permissions) && permissions >= 0) {
        canApprove =
          (permissions & PERMISSION_ADMIN) !== 0 ||
          (permissions & PERMISSION_MANAGE_REQUESTS) !== 0;
      }
    }

    const entries = recentBody.results;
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
          str(media?.title) ?? str(media?.name) ?? str(raw.title) ?? str(raw.name);
        const inlinePoster = posterUrl(media?.posterPath) ?? posterUrl(raw.posterPath);
        const detail = inlineTitle && inlinePoster ? null : await fetchDetail(type, tmdbId);
        const fallbackTitle =
          type === 'tv' ? 'Unknown series' : type === 'movie' ? 'Unknown movie' : 'Unknown title';
        return {
          id: requestId(raw.id, `${type}:${tmdbId ?? 'unknown'}:${index}`),
          title: inlineTitle ?? detail?.title ?? fallbackTitle,
          mediaType: type,
          status: requestStatus(raw),
          requestedBy: requestedByOf(raw),
          requestedAt: str(raw.createdAt),
          posterUrl: inlinePoster ?? detail?.posterUrl ?? null,
          linkUrl: requestLink(base, type, tmdbId),
        };
      }),
    );
    const requests = mapped.filter((r): r is SeerrRequest => r !== null);

    return { pending, total: pageInfoResults(recentBody), requests, canApprove };
  });
}

// POST /api/v1/request/{requestId}/approve (upstream routes/request.ts:
// isAuthenticated(Permission.MANAGE_REQUESTS); an X-Api-Key authenticates as
// the original administrator, id 1, in middleware/auth.ts). Refuses unless
// the instance opted in — the setting check is re-enforced here, not just
// hidden in the UI, so a stale widget cannot approve on a disabled instance.
export async function seerrAction(
  config: SeerrConfig,
  id: unknown,
): Promise<{ ok: true } | { error: string }> {
  if (config.allowApprove !== true) {
    return { error: 'Seerr quick approve is disabled' };
  }
  const requestId = approveId(id);
  if (requestId === null) return { error: 'Seerr approve: invalid request id' };
  const resolved = resolveConfig(config);
  if ('error' in resolved) return resolved;
  const { base, key } = resolved;

  try {
    const res = await fetch(`${base}/api/v1/request/${requestId}/approve`, {
      method: 'POST',
      headers: { 'X-Api-Key': key, Accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return { error: `Seerr approve failed: ${res.status}` };
    return { ok: true };
  } catch (err) {
    return {
      error: err instanceof Error ? `Seerr approve failed: ${err.message}` : 'Seerr approve failed',
    };
  }
}
