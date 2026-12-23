import type { HomeAssistantEntity, HomeAssistantPayload } from '../types';
import { normalizeBase, soft, TIMEOUT_MS } from './http';

export type HomeAssistantConfig = {
  url?: string;
  token?: string;
  entities?: string[];
  max?: number | string;
};

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

// Validate the admin-configured base URL the way seerr.ts/sitewatcher.ts
// validate theirs (http/https only, no embedded credentials). The credentials
// rejection matters here: a URL with userinfo could ride into fetch errors,
// and the long-lived token must never appear in a payload, error, or URL —
// it only ever goes in the Authorization header. Private/LAN hosts stay
// allowed on purpose, like every other integration.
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

function entityIds(config: HomeAssistantConfig): string[] {
  if (!Array.isArray(config.entities)) return [];
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const entry of config.entities) {
    const id = str(entry);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

function domainOf(entityId: string): string {
  return entityId.split('.')[0] || entityId;
}

// A configured entity Home Assistant does not know (404), or whose individual
// fetch fails for any other reason (5xx, network, malformed payload), degrades
// to an 'unavailable' row naming the entity, instead of failing the whole
// card — healthy entities still render. Only auth failures (401/403) fail the
// card, via TokenRejectedError below.
class TokenRejectedError extends Error {}

function unavailableEntity(entityId: string): HomeAssistantEntity {
  return {
    entityId,
    name: entityId,
    state: 'unavailable',
    unit: null,
    domain: domainOf(entityId),
  };
}

function stateString(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return 'unknown';
}

async function fetchEntity(
  base: string,
  token: string,
  entityId: string,
): Promise<HomeAssistantEntity> {
  const res = await fetch(`${base}/api/states/${encodeURIComponent(entityId)}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (res.status === 401 || res.status === 403) {
    throw new TokenRejectedError(`Home Assistant rejected the token (${res.status})`);
  }
  if (res.status === 404) return unavailableEntity(entityId);
  if (!res.ok) throw new Error(`Home Assistant error: ${res.status}`);

  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new Error('Home Assistant returned an invalid response');
  }
  const raw = record(body);
  if (!raw) throw new Error('Home Assistant returned an invalid response');

  const resolvedId = str(raw.entity_id) ?? entityId;
  const attributes = record(raw.attributes) ?? {};
  const deviceClass = str(attributes.device_class);
  return {
    entityId: resolvedId,
    name: str(attributes.friendly_name) ?? resolvedId,
    state: stateString(raw.state),
    unit: str(attributes.unit_of_measurement),
    domain: domainOf(resolvedId),
    ...(deviceClass ? { deviceClass } : {}),
  };
}

function resolveWanted(ids: string[], max: unknown): string[] {
  if (max === undefined || max === null || max === '') return ids;
  const n = Number(max);
  if (!Number.isFinite(n)) return ids;
  if (n <= 0) return [];
  return ids.slice(0, Math.round(n));
}

export async function getHomeAssistantEntities(
  config: HomeAssistantConfig,
): Promise<HomeAssistantPayload | { error: string }> {
  const rawBase = normalizeBase(config.url);
  if (!rawBase) return { error: 'Home Assistant URL not configured' };
  const token = (typeof config.token === 'string' ? config.token.trim() : '') || null;
  if (!token) return { error: 'Home Assistant token not configured' };
  const base = validatedBase(rawBase);
  if (!base) return { error: 'Home Assistant URL is invalid' };

  const ids = entityIds(config);
  if (ids.length === 0) return { entities: [] };

  // Max items is display-side in the widget too; here it caps how many
  // configured entities we fetch per poll. An explicit max <= 0 means "show
  // none" (fetch nothing), while an absent/non-numeric max leaves the full
  // configured list in place.
  const wanted = resolveWanted(ids, config.max);
  if (wanted.length === 0) return { entities: [] };

  return soft('Home Assistant', async () => {
    const settled = await Promise.allSettled(wanted.map((id) => fetchEntity(base, token, id)));
    const entities: HomeAssistantEntity[] = [];
    for (const [index, result] of settled.entries()) {
      if (result.status === 'fulfilled') {
        entities.push(result.value);
      } else if (result.reason instanceof TokenRejectedError) {
        // Auth failure is global: the token will fail every entity, so the
        // whole card reports it instead of a column of unavailable rows.
        throw result.reason;
      } else {
        entities.push(unavailableEntity(wanted[index]));
      }
    }
    return { entities };
  });
}
