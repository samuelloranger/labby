import { z } from 'zod';
import type { SabnzbdPayload, SabnzbdSlot } from '../types';
import { normalizeBase, readJson, scalar, soft, TIMEOUT_MS, text } from './http';

export type SabnzbdConfig = { url?: string; apiKey?: string; max?: number };

const QueueSchema = z
  .object({
    error: text,
    queue: z
      .object({
        paused: z.boolean().nullish(),
        kbpersec: scalar,
        mbleft: scalar,
        timeleft: text,
        slots: z.array(
          z.object({
            nzo_id: z.string(),
            filename: z.string(),
            percentage: scalar,
            mbleft: scalar,
            timeleft: text,
            status: text,
          }),
        ),
      })
      .nullish(),
  })
  .refine((body) => body.error != null || body.queue != null, {
    path: ['queue'],
    message: 'missing',
  });

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

export async function getSabnzbdQueue(
  config: SabnzbdConfig,
): Promise<SabnzbdPayload | { error: string }> {
  const base = normalizeBase(config.url);
  const key = config.apiKey ?? null;
  if (!base) return { error: 'SABNZBD_URL not configured' };
  if (!key) return { error: 'SABNZBD_API_KEY not configured' };

  return soft('SABnzbd', async () => {
    const res = await fetch(
      `${base}/api?mode=queue&output=json&apikey=${encodeURIComponent(key)}`,
      { signal: AbortSignal.timeout(TIMEOUT_MS) },
    );
    if (!res.ok) return { error: `SABnzbd error: ${res.status}` };

    const body = await readJson(res, 'SABnzbd', QueueSchema);
    // SABnzbd returns HTTP 200 with { error } on a bad apikey.
    const { queue } = body;
    if (body.error != null || !queue) return { error: body.error ?? 'SABnzbd error' };

    const slots: SabnzbdSlot[] = queue.slots.map((s) => ({
      id: s.nzo_id,
      name: s.filename,
      progress: num(s.percentage),
      sizeLeftMb: num(s.mbleft),
      timeLeft: s.timeleft ?? '',
      status: s.status ?? '',
    }));

    return {
      paused: Boolean(queue.paused),
      speedBps: Math.round(num(queue.kbpersec) * 1024),
      sizeLeftMb: num(queue.mbleft),
      timeLeft: queue.timeleft ?? '',
      slots,
    };
  });
}

export async function sabnzbdAction(
  config: SabnzbdConfig,
  nzoId: string,
  action: 'pause' | 'resume',
): Promise<{ ok: true } | { error: string }> {
  const base = normalizeBase(config.url);
  const key = config.apiKey ?? null;
  if (!base) return { error: 'SABNZBD_URL not configured' };
  if (!key) return { error: 'SABNZBD_API_KEY not configured' };

  try {
    const res = await fetch(
      `${base}/api?mode=queue&name=${action}&value=${encodeURIComponent(nzoId)}&apikey=${encodeURIComponent(key)}`,
      { signal: AbortSignal.timeout(TIMEOUT_MS) },
    );
    if (!res.ok) return { error: `SABnzbd ${action} failed: ${res.status}` };
    return { ok: true };
  } catch (err) {
    return { error: err instanceof Error ? err.message : `SABnzbd ${action} failed` };
  }
}
