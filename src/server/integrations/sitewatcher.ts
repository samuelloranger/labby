import { z } from 'zod';
import type { SiteWatcherDomain, SiteWatcherPayload } from '../types';
import { normalizeBase, readJson, scalar, soft, TIMEOUT_MS } from './http';

export type SiteWatcherConfig = {
  url?: string;
  days?: number | string;
  max?: number;
};

const TotalsSchema = z
  .object({
    successful: scalar,
    failed: scalar,
    sample_count: scalar,
    success_percent: scalar,
  })
  .nullish();

// A published status page always has a domains array; missing it means the
// response is not a status payload, not an empty board. Entries stay tolerant
// because one malformed row should not discard the healthy ones.
const StatusSchema = z.object({
  days: scalar,
  timezone: z.string().nullish(),
  totals: TotalsSchema,
  domains: z.array(z.unknown()),
});

// A published SiteWatcher status page only accepts these windows (its
// /data endpoint 404s on anything else), so snap every other value to 1.
const ALLOWED_DAYS = [1, 7, 30] as const;

function resolveDays(value: unknown): number {
  const n = Number(value);
  return (ALLOWED_DAYS as readonly number[]).includes(n) ? n : 1;
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function count(value: unknown): number | null {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function percent(value: unknown): number | null {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(100, Math.max(0, n)) : null;
}

// Validate the admin-configured base URL the way favicon.ts validates its
// fetch target (http/https only), and reject embedded credentials so they
// can never ride along into fetch errors or logs. Private/LAN hosts stay
// allowed on purpose: like every other integration here, SiteWatcher is
// usually self-hosted on the homelab LAN the dashboard already trusts.
function dataUrl(base: string, days: number): string | null {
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
  // Forgive pasting the full data endpoint (…/demo/data?days=7) as the base.
  url.pathname = `${url.pathname.replace(/\/$/, '').replace(/\/data$/, '')}/data`;
  url.searchParams.set('days', String(days));
  return url.href;
}

const CURRENT_STATES = new Set(['available', 'unavailable', 'paused', 'no_recent_data', 'unknown']);
const AVAILABILITIES = new Set(['available', 'unavailable', 'unknown']);

// The issue asked for `current_state`; newer payloads also carry
// `latest_availability`. Prefer current_state (it knows paused/no-data)
// and fall back to latest_availability for payloads that only send that.
function domainStatus(raw: Record<string, unknown>): SiteWatcherDomain['status'] {
  const current =
    typeof raw.current_state === 'string' ? raw.current_state.trim().toLowerCase() : '';
  if (CURRENT_STATES.has(current)) return current as SiteWatcherDomain['status'];
  const latest =
    typeof raw.latest_availability === 'string' ? raw.latest_availability.trim().toLowerCase() : '';
  if (AVAILABILITIES.has(latest)) return latest as SiteWatcherDomain['status'];
  return 'unknown';
}

export async function getSiteWatcherStatus(
  config: SiteWatcherConfig,
): Promise<SiteWatcherPayload | { error: string }> {
  const base = normalizeBase(config.url);
  if (!base) return { error: 'SiteWatcher URL not configured' };
  const requestedDays = resolveDays(config.days);
  const url = dataUrl(base, requestedDays);
  if (!url) return { error: 'SiteWatcher URL is invalid' };

  return soft('SiteWatcher', async () => {
    const res = await fetch(url, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return { error: `SiteWatcher error: ${res.status}` };

    const raw = await readJson(res, 'SiteWatcher', StatusSchema);
    const totals = raw.totals;
    const successful = count(totals?.successful);
    const failed = count(totals?.failed);
    // Upstream sends success_percent: null when nothing was sampled yet;
    // derive it from the counts when an older instance omits the field.
    const successPercent =
      percent(totals?.success_percent) ??
      (successful !== null && failed !== null && successful + failed > 0
        ? (successful / (successful + failed)) * 100
        : null);

    const domains: SiteWatcherDomain[] = [];
    for (const entry of raw.domains) {
      const item = record(entry);
      const domain = typeof item?.domain === 'string' ? item.domain.trim() : '';
      if (!item || !domain) continue;
      const domainTotals = record(item.totals);
      domains.push({
        domain,
        status: domainStatus(item),
        successPercent: percent(domainTotals?.success_percent),
        sampleCount: count(domainTotals?.sample_count),
      });
    }

    const upstreamDays = Number(raw.days);
    return {
      days: (ALLOWED_DAYS as readonly number[]).includes(upstreamDays)
        ? upstreamDays
        : requestedDays,
      timezone: typeof raw.timezone === 'string' && raw.timezone ? raw.timezone : null,
      successPercent,
      successful,
      failed,
      sampleCount: count(totals?.sample_count),
      domains,
    };
  });
}
