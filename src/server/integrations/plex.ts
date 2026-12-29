import { z } from 'zod';
import type { PlexPayload, PlexSession, RecentMediaPayload } from '../types';
import { normalizeBase, readJson, scalar, soft, TIMEOUT_MS, text } from './http';
import { groupSeasons, RECENT_FETCH, type RecentCandidate } from './recent';

export type PlexConfig = { url?: string; token?: string };

// Plex omits Metadata / Directory when there is nothing to list, so only the
// MediaContainer envelope is required.
const SessionsSchema = z.object({
  MediaContainer: z.object({
    Metadata: z
      .array(
        z.object({
          sessionKey: scalar,
          ratingKey: scalar,
          title: text,
          grandparentTitle: text,
          parentIndex: scalar,
          index: scalar,
          year: scalar,
          viewOffset: scalar,
          duration: scalar,
          thumb: text,
          grandparentThumb: text,
          TranscodeSession: z.unknown().optional(),
          Media: z.array(z.object({ videoResolution: scalar })).nullish(),
          User: z.object({ title: text }).nullish(),
          Player: z.object({ title: text, product: text }).nullish(),
        }),
      )
      .nullish(),
  }),
});

const LibrarySchema = z.object({
  MediaContainer: z.object({
    Directory: z.array(z.object({ key: scalar, type: z.string() })).nullish(),
    Metadata: z
      .array(
        z.object({
          ratingKey: z.union([z.string(), z.number()]),
          type: z.string(),
          title: text,
          grandparentTitle: text,
          grandparentRatingKey: scalar,
          parentIndex: scalar,
          index: scalar,
          year: scalar,
          addedAt: scalar,
          thumb: text,
          grandparentThumb: text,
        }),
      )
      .nullish(),
  }),
});

export async function getPlexSessions(
  config: PlexConfig,
): Promise<PlexPayload | { error: string }> {
  const base = normalizeBase(config.url);
  const token = config.token ?? null;
  if (!base) return { error: 'PLEX_URL not configured' };
  if (!token) return { error: 'PLEX_TOKEN not configured' };

  return soft('Plex', async () => {
    const res = await fetch(`${base}/status/sessions`, {
      headers: { 'X-Plex-Token': token, Accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return { error: `Plex error: ${res.status}` };

    const body = await readJson(res, 'Plex', SessionsSchema);
    const raw = body.MediaContainer.Metadata ?? [];
    const sessions: PlexSession[] = [];

    for (const m of raw) {
      const viewOffset = Number(m.viewOffset ?? 0);
      const duration = Number(m.duration ?? 0);
      const progress = duration > 0 ? Math.round((viewOffset / duration) * 100) : 0;

      const transcode = m.TranscodeSession != null;
      const media = m.Media?.[0];
      const resolution = media?.videoResolution ? String(media.videoResolution) : '';
      const quality = resolution
        ? /^\d+$/.test(resolution)
          ? `${resolution}p`
          : resolution
        : 'unknown';

      const year = m.year ? String(m.year) : '';
      const series = m.grandparentTitle ? String(m.grandparentTitle) : '';
      const episode =
        m.index != null && m.parentIndex != null
          ? `S${String(m.parentIndex).padStart(2, '0')}E${String(m.index).padStart(2, '0')}`
          : '';
      const title = series
        ? `${series} — ${episode || String(m.title ?? 'Unknown')}`
        : String(m.title ?? 'Unknown');

      const thumb = m.thumb ?? m.grandparentThumb;

      sessions.push({
        id: String(m.sessionKey ?? m.ratingKey ?? crypto.randomUUID()),
        title,
        subtitle: [year, quality, transcode ? 'transcode' : 'direct play']
          .filter(Boolean)
          .join(' · '),
        user: m.User?.title ?? 'unknown',
        device: m.Player?.title ?? m.Player?.product ?? 'unknown',
        progress,
        // Proxied path; the widget rewrites it to the per-integration route so the token stays server-side.
        posterUrl: thumb ? `/api/plex/image?path=${encodeURIComponent(thumb)}` : undefined,
        isTranscoding: transcode,
      });
    }

    return { sessions, playing: sessions.length };
  });
}

export async function getPlexRecent(
  config: PlexConfig,
): Promise<RecentMediaPayload | { error: string }> {
  const base = normalizeBase(config.url);
  const token = config.token ?? null;
  if (!base) return { error: 'PLEX_URL not configured' };
  if (!token) return { error: 'PLEX_TOKEN not configured' };

  return soft('Plex', async () => {
    const get = async (path: string, size?: number) => {
      const res = await fetch(`${base}${path}`, {
        headers: {
          'X-Plex-Token': token,
          Accept: 'application/json',
          ...(size ? { 'X-Plex-Container-Start': '0', 'X-Plex-Container-Size': String(size) } : {}),
        },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`Plex error: ${res.status}`);
      return readJson(res, 'Plex', LibrarySchema);
    };

    // Sorting by addedAt is per section, so query each movie/show section and merge.
    const sections = (await get('/library/sections')).MediaContainer.Directory ?? [];
    const lists = await Promise.all(
      sections.flatMap((section) => {
        const type = section.type === 'movie' ? '1' : section.type === 'show' ? '4' : null;
        if (!type || section.key == null) return [];
        const params = new URLSearchParams({ type, sort: 'addedAt:desc' });
        return [
          get(
            `/library/sections/${encodeURIComponent(String(section.key))}/all?${params}`,
            RECENT_FETCH,
          ),
        ];
      }),
    );
    const metadata = lists
      .flatMap((body) => body.MediaContainer.Metadata ?? [])
      .sort((a, b) => Number(b.addedAt ?? 0) - Number(a.addedAt ?? 0))
      .slice(0, RECENT_FETCH);

    const items: RecentCandidate[] = metadata.flatMap((item) => {
      const id = String(item.ratingKey);
      const kind = item.type === 'movie' ? 'movie' : item.type === 'episode' ? 'tv' : null;
      if (!id || !kind) return [];
      const episode =
        item.parentIndex != null && item.index != null
          ? `S${String(item.parentIndex).padStart(2, '0')}E${String(item.index).padStart(2, '0')}`
          : '';
      const name = String(item.title ?? 'Unknown');
      const seriesKey = item.grandparentRatingKey ?? item.grandparentTitle;
      const season =
        kind === 'tv' && seriesKey != null && item.parentIndex != null
          ? {
              key: `${seriesKey}:${item.parentIndex}`,
              label: `S${String(item.parentIndex).padStart(2, '0')}`,
            }
          : undefined;
      const thumb = kind === 'tv' ? (item.grandparentThumb ?? item.thumb) : item.thumb;
      const addedAt = Number(item.addedAt);
      return [
        {
          id,
          kind,
          title: kind === 'tv' ? String(item.grandparentTitle ?? name) : name,
          subtitle:
            kind === 'tv'
              ? [episode, name].filter(Boolean).join(' · ')
              : item.year
                ? String(item.year)
                : '',
          addedAt:
            Number.isFinite(addedAt) && addedAt > 0 ? new Date(addedAt * 1000).toISOString() : '',
          posterUrl:
            typeof thumb === 'string' && thumb.startsWith('/') && !thumb.startsWith('//')
              ? `/api/plex/image?path=${encodeURIComponent(thumb)}`
              : undefined,
          season,
        },
      ];
    });
    return { items: groupSeasons(items) };
  });
}

/**
 * Fetches a Plex poster server-side (with the token). `thumbPath` comes from the
 * session payload and is echoed back by the browser, so it MUST be validated as a
 * server-relative path before use — otherwise it is an SSRF vector.
 */
export async function getPlexImage(
  config: PlexConfig,
  thumbPath: string,
): Promise<Response | { error: string }> {
  const base = normalizeBase(config.url);
  const token = config.token ?? null;
  if (!base) return { error: 'PLEX_URL not configured' };
  if (!token) return { error: 'PLEX_TOKEN not configured' };
  // Reject absolute URLs and protocol-relative paths; only same-host relative paths allowed.
  if (!thumbPath.startsWith('/') || thumbPath.startsWith('//')) {
    return { error: 'Invalid image path' };
  }

  try {
    const res = await fetch(`${base}${thumbPath}`, {
      headers: { 'X-Plex-Token': token },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return { error: `Plex image error: ${res.status}` };
    return res;
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'Plex image failed' };
  }
}
