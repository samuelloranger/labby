import { z } from 'zod';
import type { SpeedtestPayload } from '../types';
import { normalizeBase, readJson, scalar, soft, TIMEOUT_MS, text } from './http';

export type SpeedtestConfig = { url?: string; apiToken?: string };

async function speedtestFetch(
  config: SpeedtestConfig,
  path: string,
  init?: RequestInit,
): Promise<Response> {
  const base = normalizeBase(config.url);
  const tok = config.apiToken?.trim() || null;
  if (!base) throw new Error('SPEEDTEST_TRACKER_URL not configured');
  if (!tok) throw new Error('SPEEDTEST_TRACKER_API_TOKEN not configured');

  return fetch(`${base}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${tok}`,
      Accept: 'application/json',
      ...(init?.headers as Record<string, string>),
    },
    signal: init?.signal ?? AbortSignal.timeout(TIMEOUT_MS),
  });
}

// Failed runs report null speeds.
const ResultsSchema = z.object({
  data: z.array(
    z.object({
      id: z.union([z.number(), z.string()]),
      ping: scalar,
      download: scalar,
      upload: scalar,
      created_at: text,
      data: z.object({ timestamp: z.iso.datetime() }).optional().catch(undefined),
    }),
  ),
});

// Tracker's created_at is in APP_TIMEZONE. Ookla records UTC a few seconds apart.
function resultTimes(results: z.infer<typeof ResultsSchema>['data']) {
  const quarterHour = 15 * 60 * 1000;
  const samples: { local: number; offset: number }[] = [];
  const times = results.map((item) => {
    const utc = item.data?.timestamp;
    const created = item.created_at?.trim().replace(' ', 'T');
    if (!created || /(?:Z|[+-]\d{2}:?\d{2})$/.test(created)) {
      return { time: utc || created || new Date().toISOString() };
    }
    const time = `${created}Z`;
    const local = Date.parse(time);
    if (utc && Number.isFinite(local)) {
      const offset = Math.round((Date.parse(utc) - local) / quarterHour) * quarterHour;
      samples.push({ local, offset });
    }
    return { time: utc ?? time, local: utc ? undefined : local };
  });

  // Failed runs have no Ookla time. Use the closest sample across DST changes.
  return times.map(({ time, local }) => {
    if (local === undefined || !Number.isFinite(local) || !samples.length) return time;
    const nearest = samples.reduce((a, b) =>
      Math.abs(a.local - local) <= Math.abs(b.local - local) ? a : b,
    );
    return new Date(local + nearest.offset).toISOString();
  });
}

export async function getSpeedtestSummary(
  config: SpeedtestConfig,
  max = 10,
): Promise<SpeedtestPayload | { error: string }> {
  const base = normalizeBase(config.url);
  const tok = config.apiToken?.trim() || null;
  if (!base) return { error: 'SPEEDTEST_TRACKER_URL not configured' };
  if (!tok) return { error: 'SPEEDTEST_TRACKER_API_TOKEN not configured' };

  return soft('Speedtest Tracker', async () => {
    const res = await speedtestFetch(config, `/api/v1/results?sort=-created_at&per_page=${max}`);
    if (!res.ok) return { error: `Speedtest Tracker error: ${res.status}` };

    const { data } = await readJson(res, 'Speedtest Tracker', ResultsSchema);

    const times = resultTimes(data);
    const history = data.map((item, i) => ({
      id: Number(item.id),
      ping: Number(item.ping ?? 0),
      download: Number(item.download ?? 0) * 8,
      upload: Number(item.upload ?? 0) * 8,
      createdAt: times[i],
    }));

    return {
      latest: history[0] ?? null,
      history,
    };
  });
}

export async function triggerSpeedtestRun(
  config: SpeedtestConfig,
): Promise<{ ok: true } | { error: string }> {
  const base = normalizeBase(config.url);
  const tok = config.apiToken?.trim() || null;
  if (!base) return { error: 'SPEEDTEST_TRACKER_URL not configured' };
  if (!tok) return { error: 'SPEEDTEST_TRACKER_API_TOKEN not configured' };

  try {
    const res = await speedtestFetch(config, '/api/v1/speedtests/run', {
      method: 'POST',
    });
    if (!res.ok) return { error: `Speedtest trigger failed: ${res.status}` };
    return { ok: true };
  } catch (err) {
    return {
      error: err instanceof Error ? err.message : 'Speedtest trigger failed',
    };
  }
}
