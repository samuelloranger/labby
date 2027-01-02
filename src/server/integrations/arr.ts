import { z } from 'zod';
import type { ArrItem, ArrPayload } from '../types';
import { normalizeBase, num, ResponseShapeError, readJson, soft, TIMEOUT_MS, text } from './http';

export type ArrKind = 'radarr' | 'sonarr';
export type ArrConfig = { url?: string; apiKey?: string };

async function arrFetch(config: ArrConfig, kind: ArrKind, path: string): Promise<Response> {
  const base = normalizeBase(config.url);
  const key = config.apiKey?.trim() || null;
  if (!base) throw new Error(`${kind.toUpperCase()}_URL not configured`);
  if (!key) throw new Error(`${kind.toUpperCase()}_API_KEY not configured`);
  return fetch(`${base}${path}`, {
    headers: { 'X-Api-Key': key, Accept: 'application/json' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
}

const images = z.array(z.object({ coverType: text, remoteUrl: text })).nullish();

const calendarFields = {
  id: z.number(),
  title: text,
  inCinemas: text,
  airDateUtc: text,
  airDate: text,
  status: text,
  monitored: z.boolean().nullish(),
  images,
  seasonNumber: num,
  episodeNumber: num,
  // Sonarr only embeds the series when asked to.
  series: z.object({ title: text, images }).nullish(),
};

const CalendarSchema = {
  radarr: z.array(z.object({ ...calendarFields, title: z.string() })),
  sonarr: z.array(
    z.object({ ...calendarFields, seasonNumber: z.number(), episodeNumber: z.number() }),
  ),
};

type CalendarItem = z.output<(typeof CalendarSchema)[ArrKind]>[number];

const StatusSchema = z.object({ version: text });

const QueueSchema = z
  .object({ totalRecords: num, records: z.array(z.unknown()).nullish() })
  .refine((q) => q.totalRecords != null || q.records != null, {
    path: ['totalRecords'],
    message: 'missing',
  });

const WantedSchema = z.object({ totalRecords: z.number() });

function imageUrl(list: z.output<typeof images>): string | undefined {
  return list?.find((img) => img.coverType === 'poster' && img.remoteUrl)?.remoteUrl ?? undefined;
}

function mapCalendar(kind: ArrKind, item: CalendarItem): ArrItem {
  const { series } = item;
  const title =
    kind === 'radarr'
      ? (item.title ?? 'Unknown movie')
      : `${series?.title ?? 'Unknown series'} ${item.seasonNumber != null ? `S${String(item.seasonNumber).padStart(2, '0')}` : ''}${item.episodeNumber != null ? `E${String(item.episodeNumber).padStart(2, '0')}` : ''}`.trim();
  // Radarr sends a calendar date as UTC midnight; keep the date alone so it does
  // not shift with the viewer's timezone. Sonarr's airDateUtc is a real instant.
  const inCinemas = item.inCinemas?.slice(0, 10);
  return {
    id: String(item.id),
    title,
    date: (inCinemas ?? item.airDateUtc ?? item.airDate) || null,
    status: String(item.status ?? item.monitored ?? ''),
    posterUrl: imageUrl(kind === 'radarr' ? item.images : series?.images),
  };
}

async function getJson<S extends z.ZodType>(
  config: ArrConfig,
  kind: ArrKind,
  path: string,
  schema: S,
): Promise<z.output<S>> {
  const res = await arrFetch(config, kind, path);
  if (!res.ok) throw new Error(`${kind} error: ${res.status}`);
  return readJson(res, kind, schema);
}

export async function getArrSummary(
  config: ArrConfig,
  kind: ArrKind,
): Promise<ArrPayload | { error: string }> {
  const base = normalizeBase(config.url);
  const key = config.apiKey?.trim() || null;
  if (!base) return { error: `${kind.toUpperCase()}_URL not configured` };
  if (!key) return { error: `${kind.toUpperCase()}_API_KEY not configured` };

  return soft(kind, async () => {
    const now = new Date();
    const end = new Date(now.getTime() + 14 * 86_400_000);
    const params = new URLSearchParams({
      start: now.toISOString(),
      end: end.toISOString(),
      unmonitored: 'false',
    });
    // Sonarr omits the series object unless asked; Radarr's calendar has no
    // series concept, so only Sonarr gets the parameter.
    if (kind === 'sonarr') params.set('includeSeries', 'true');

    const [status, queue, wanted, calendar] = await Promise.all([
      getJson(config, kind, '/api/v3/system/status', StatusSchema),
      getJson(config, kind, '/api/v3/queue?page=1&pageSize=1', QueueSchema),
      getJson(config, kind, '/api/v3/wanted/missing?page=1&pageSize=1', WantedSchema).catch(
        (err) => {
          // The count is optional when the endpoint fails, not when it lies.
          if (err instanceof ResponseShapeError) throw err;
          return null;
        },
      ),
      getJson(config, kind, `/api/v3/calendar?${params}`, CalendarSchema[kind]),
    ]);

    return {
      version: status.version ?? null,
      queue: queue.totalRecords ?? queue.records?.length ?? 0,
      missing: wanted?.totalRecords ?? null,
      upcoming: calendar.map((item) => mapCalendar(kind, item)).slice(0, 5),
    };
  });
}
