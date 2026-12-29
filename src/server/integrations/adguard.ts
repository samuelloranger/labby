import { z } from 'zod';
import type { AdGuardPayload } from '../types';
import { normalizeBase, num, readJson, soft, TIMEOUT_MS } from './http';

export type AdGuardConfig = { url?: string; user?: string; pass?: string };

const StatsSchema = z.object({
  num_dns_queries: z.number(),
  num_blocked_filtering: z.number(),
  avg_processing_time: num,
});

const StatusSchema = z.object({
  protection_enabled: z.boolean(),
  rules_count: num,
  filtering_enabled_rules: num,
});

function buildAuthHeaders(config: AdGuardConfig): Record<string, string> {
  const user = config.user ?? '';
  const pass = config.pass ?? '';
  const headers: Record<string, string> = {};
  if (user || pass) {
    headers.Authorization = `Basic ${btoa(`${user}:${pass}`)}`;
  }
  return headers;
}

async function adguardFetch(
  config: AdGuardConfig,
  path: string,
  init?: RequestInit,
): Promise<Response> {
  const base = normalizeBase(config.url);
  if (!base) throw new Error('ADGUARD_URL not configured');
  return fetch(`${base}${path}`, {
    ...init,
    headers: { ...buildAuthHeaders(config), ...(init?.headers as Record<string, string>) },
    signal: init?.signal ?? AbortSignal.timeout(TIMEOUT_MS),
  });
}

export async function getAdGuardStats(
  config: AdGuardConfig,
): Promise<AdGuardPayload | { error: string }> {
  const base = normalizeBase(config.url);
  if (!base) return { error: 'ADGUARD_URL not configured' };

  return soft('AdGuard', async () => {
    const [statsRes, statusRes] = await Promise.all([
      adguardFetch(config, '/control/stats'),
      adguardFetch(config, '/control/status'),
    ]);

    if (!statsRes.ok) return { error: `AdGuard stats error: ${statsRes.status}` };
    if (!statusRes.ok) return { error: `AdGuard status error: ${statusRes.status}` };

    const stats = await readJson(statsRes, 'AdGuard', StatsSchema);
    const status = await readJson(statusRes, 'AdGuard', StatusSchema);

    const numDnsQueries = stats.num_dns_queries;
    const numBlocked = stats.num_blocked_filtering;
    const blockedPercent =
      numDnsQueries > 0 ? Math.round((numBlocked / numDnsQueries) * 1000) / 10 : 0;

    return {
      queries: numDnsQueries,
      blockedPercent,
      avgLatencyMs: Math.round((stats.avg_processing_time ?? 0) * 1000),
      rulesCount: status.rules_count ?? status.filtering_enabled_rules ?? 0,
      protectionEnabled: status.protection_enabled,
    };
  });
}

export async function setAdGuardProtection(
  config: AdGuardConfig,
  enabled: boolean,
  durationMs?: number,
): Promise<{ ok: true } | { error: string }> {
  const base = normalizeBase(config.url);
  if (!base) return { error: 'ADGUARD_URL not configured' };

  try {
    const body: Record<string, unknown> = { enabled };
    if (durationMs != null) body.duration = Math.round(durationMs / 1000);
    const res = await adguardFetch(config, '/control/protection', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) return { error: `AdGuard protection toggle failed: ${res.status}` };
    return { ok: true };
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'AdGuard protection toggle failed' };
  }
}
