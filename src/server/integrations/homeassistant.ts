import type {
  HomeAssistantEntity,
  HomeAssistantEntityListPayload,
  HomeAssistantPayload,
} from '../types';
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

// Shared config resolution for the read, list, and service-call flows.
// Config records are arbitrary JSON, so non-string url/token degrade to
// "not configured", never throw outside soft().
function resolveConfig(
  config: HomeAssistantConfig,
): { base: string; token: string } | { error: string } {
  const rawBase = normalizeBase(config.url);
  if (!rawBase) return { error: 'Home Assistant URL not configured' };
  const token = (typeof config.token === 'string' ? config.token.trim() : '') || null;
  if (!token) return { error: 'Home Assistant token not configured' };
  const base = validatedBase(rawBase);
  if (!base) return { error: 'Home Assistant URL is invalid' };
  return { base, token };
}

// Parse one HA state object defensively; raw attributes beyond the fields
// below are dropped, never forwarded.
function parseEntity(raw: Record<string, unknown>, fallbackId: string): HomeAssistantEntity {
  const resolvedId = str(raw.entity_id) ?? fallbackId;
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
  return parseEntity(raw, entityId);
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
  const resolved = resolveConfig(config);
  if ('error' in resolved) return resolved;
  const { base, token } = resolved;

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

// GET /api/states — every entity HA knows, sanitized to the shared entity
// shape (no raw attributes dump, no token) and sorted domain, then name, so
// the Manage Services picker groups devices sensibly.
export async function listHomeAssistantEntities(
  config: HomeAssistantConfig,
): Promise<HomeAssistantEntityListPayload | { error: string }> {
  const resolved = resolveConfig(config);
  if ('error' in resolved) return resolved;
  const { base, token } = resolved;

  return soft('Home Assistant', async () => {
    const res = await fetch(`${base}/api/states`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.status === 401 || res.status === 403) {
      throw new TokenRejectedError(`Home Assistant rejected the token (${res.status})`);
    }
    if (!res.ok) throw new Error(`Home Assistant error: ${res.status}`);

    let body: unknown;
    try {
      body = await res.json();
    } catch {
      throw new Error('Home Assistant returned an invalid response');
    }
    if (!Array.isArray(body)) throw new Error('Home Assistant returned an invalid response');

    const seen = new Set<string>();
    const entities: HomeAssistantEntity[] = [];
    for (const entry of body) {
      const raw = record(entry);
      const entityId = raw ? str(raw.entity_id) : null;
      if (!raw || !entityId || seen.has(entityId)) continue;
      seen.add(entityId);
      entities.push(parseEntity(raw, entityId));
    }
    entities.sort(
      (a, b) =>
        a.domain.localeCompare(b.domain) ||
        a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }),
    );
    return { entities, count: entities.length };
  });
}

export type HomeAssistantActionName = 'turn_on' | 'turn_off' | 'toggle' | 'activate';

// Domains that accept turn_on/turn_off (service {domain}.turn_on/.turn_off),
// the scene/script activate pair ({domain}.turn_on), and cover toggle.
const TURN_DOMAINS = new Set(['light', 'switch', 'fan', 'input_boolean', 'automation']);
const ACTIVATE_DOMAINS = new Set(['scene', 'script']);
const ACTION_NAMES = new Set<string>(['turn_on', 'turn_off', 'toggle', 'activate']);

// HA entity_ids are "<domain>.<object_id>", lowercase. Anything else (no dot,
// uppercase, path separators, padding tricks) never reaches the URL path.
const ENTITY_ID_RE = /^[a-z][a-z0-9_]*\.[a-z0-9_]+$/;

// POST /api/services/{domain}/{service} with { entity_id } — the only write
// path in this integration, allowlisted per domain and action. The domain is
// derived from the entity_id itself, never trusted from the caller.
export async function callHomeAssistantService(
  config: HomeAssistantConfig,
  entityIdRaw: unknown,
  actionRaw: unknown,
): Promise<{ ok: true } | { error: string }> {
  const resolved = resolveConfig(config);
  if ('error' in resolved) return resolved;
  const { base, token } = resolved;

  const entityId = typeof entityIdRaw === 'string' ? entityIdRaw.trim() : '';
  if (!ENTITY_ID_RE.test(entityId)) {
    return { error: 'Home Assistant: invalid entity_id' };
  }
  const action = typeof actionRaw === 'string' ? actionRaw : '';
  if (!ACTION_NAMES.has(action)) {
    return { error: 'Home Assistant: unknown action' };
  }

  const domain = domainOf(entityId);
  let service: string;
  if (action === 'turn_on' || action === 'turn_off') {
    if (!TURN_DOMAINS.has(domain)) {
      return { error: `Home Assistant: ${action} is not supported for ${domain} entities` };
    }
    service = action;
  } else if (action === 'activate') {
    if (!ACTIVATE_DOMAINS.has(domain)) {
      return { error: `Home Assistant: activate is not supported for ${domain} entities` };
    }
    service = 'turn_on';
  } else {
    if (domain !== 'cover') {
      return { error: `Home Assistant: toggle is not supported for ${domain} entities` };
    }
    service = 'toggle';
  }

  try {
    const res = await fetch(`${base}/api/services/${domain}/${service}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ entity_id: entityId }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.status === 401 || res.status === 403) {
      return { error: `Home Assistant rejected the token (${res.status})` };
    }
    if (!res.ok) return { error: `Home Assistant service call failed: ${res.status}` };
    return { ok: true };
  } catch (err) {
    return {
      error:
        err instanceof Error
          ? `Home Assistant service call failed: ${err.message}`
          : 'Home Assistant service call failed',
    };
  }
}
