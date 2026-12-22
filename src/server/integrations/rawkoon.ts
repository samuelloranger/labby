import { z } from 'zod';
import type { RawkoonPayload } from '../types';
import { normalizeBase, soft, TIMEOUT_MS } from './http';

export type RawkoonConfig = { url?: string; apiKey?: string };

// Contract of GET /api/labby/summary. Unknown fields are dropped.
const SummarySchema = z.object({
  upcoming: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      date: z.string().nullable(), // YYYY-MM-DD
      posterUrl: z.string().optional(),
    }),
  ),
  rss: z.object({
    status: z.enum(['ok', 'error', 'unknown']),
    releasesFound: z.number().nullable(),
    releasesGrabbed: z.number().nullable(),
    nextRunAt: z.string().nullable(),
  }),
});

export async function getRawkoonSummary(
  config: RawkoonConfig,
): Promise<RawkoonPayload | { error: string }> {
  const base = normalizeBase(config.url);
  const key = config.apiKey?.trim() || null;
  if (!base) return { error: 'RAWKOON_URL not configured' };
  if (!key) return { error: 'RAWKOON_API_KEY not configured' };

  return soft('Rawkoon', async () => {
    const res = await fetch(`${base}/api/labby/summary`, {
      headers: { 'x-api-key': key, Accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return { error: `Rawkoon error: ${res.status}` };
    const parsed = SummarySchema.safeParse(await res.json().catch(() => null));
    if (!parsed.success) return { error: 'Rawkoon returned an invalid response' };
    return parsed.data;
  });
}
