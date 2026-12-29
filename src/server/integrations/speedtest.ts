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
    }),
  ),
});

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

    const history = data.map((item) => ({
      id: Number(item.id),
      ping: Number(item.ping ?? 0),
      download: Number(item.download ?? 0) * 8,
      upload: Number(item.upload ?? 0) * 8,
      createdAt: item.created_at
        ? item.created_at.trim().replace(' ', 'T') + (item.created_at.includes('Z') ? '' : 'Z')
        : new Date().toISOString(),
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
