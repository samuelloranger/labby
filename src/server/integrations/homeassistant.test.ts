import { describe, expect, mock, test } from 'bun:test';
import { getHomeAssistantEntities } from './homeassistant';

const TOKEN = 'secret-long-lived-token';

function stubFetch(handler: (url: string, init?: RequestInit) => Promise<Response>) {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return handler(String(input), init);
  }) as unknown as typeof fetch;
  return { calls, restore: () => (globalThis.fetch = originalFetch) };
}

describe('Home Assistant client', () => {
  test('reports missing/invalid config without fetching', async () => {
    const { calls, restore } = stubFetch(async () => Response.json({}));
    try {
      expect(await getHomeAssistantEntities({})).toEqual({
        error: 'Home Assistant URL not configured',
      });
      expect(await getHomeAssistantEntities({ url: 'http://ha.test:8123' })).toEqual({
        error: 'Home Assistant token not configured',
      });
      expect(
        await getHomeAssistantEntities({ url: 'ftp://ha.test', token: TOKEN, entities: [] }),
      ).toEqual({ error: 'Home Assistant URL is invalid' });
      expect(
        await getHomeAssistantEntities({
          url: 'http://user:pass@ha.test:8123',
          token: TOKEN,
          entities: ['light.salon'],
        }),
      ).toEqual({ error: 'Home Assistant URL is invalid' });
      expect(calls).toHaveLength(0);
    } finally {
      restore();
    }
  });

  test('maps multiple entities, bearer header, friendly_name and unit', async () => {
    const { calls, restore } = stubFetch(async (url) => {
      if (url.endsWith('/api/states/light.salon')) {
        return Response.json({
          entity_id: 'light.salon',
          state: 'on',
          attributes: { friendly_name: 'Salon', icon: 'mdi:lightbulb' },
        });
      }
      if (url.endsWith('/api/states/sensor.temperature')) {
        return Response.json({
          entity_id: 'sensor.temperature',
          state: '21.4',
          attributes: {
            friendly_name: 'Temperature',
            unit_of_measurement: '°C',
            device_class: 'temperature',
          },
        });
      }
      return new Response('not found', { status: 404 });
    });
    try {
      const result = await getHomeAssistantEntities({
        url: 'http://ha.test:8123/',
        token: TOKEN,
        entities: ['light.salon', 'sensor.temperature'],
      });
      expect(result).toEqual({
        entities: [
          {
            entityId: 'light.salon',
            name: 'Salon',
            state: 'on',
            unit: null,
            domain: 'light',
            icon: 'mdi:lightbulb',
          },
          {
            entityId: 'sensor.temperature',
            name: 'Temperature',
            state: '21.4',
            unit: '°C',
            domain: 'sensor',
            deviceClass: 'temperature',
          },
        ],
      });
      expect(calls.map((c) => c.url)).toEqual([
        'http://ha.test:8123/api/states/light.salon',
        'http://ha.test:8123/api/states/sensor.temperature',
      ]);
      for (const call of calls) {
        const headers = call.init?.headers as Record<string, string>;
        expect(headers.Authorization).toBe(`Bearer ${TOKEN}`);
        expect(headers.Accept).toBe('application/json');
        expect(call.init?.signal).toBeInstanceOf(AbortSignal);
      }
      expect(JSON.stringify(result)).not.toContain(TOKEN);
    } finally {
      restore();
    }
  });

  test('falls back to entity_id when friendly_name and unit are missing', async () => {
    const { restore } = stubFetch(async () =>
      Response.json({
        entity_id: 'switch.laveuse',
        state: 'off',
        attributes: {},
      }),
    );
    try {
      const result = await getHomeAssistantEntities({
        url: 'http://ha.test:8123',
        token: TOKEN,
        entities: ['switch.laveuse'],
      });
      expect(result).toEqual({
        entities: [
          {
            entityId: 'switch.laveuse',
            name: 'switch.laveuse',
            state: 'off',
            unit: null,
            domain: 'switch',
          },
        ],
      });
    } finally {
      restore();
    }
  });

  test('a 404 entity degrades to an unavailable row, others still render', async () => {
    const { restore } = stubFetch(async (url) =>
      url.endsWith('/api/states/light.salon')
        ? Response.json({
            entity_id: 'light.salon',
            state: 'on',
            attributes: { friendly_name: 'Salon' },
          })
        : new Response('not found', { status: 404 }),
    );
    try {
      const result = await getHomeAssistantEntities({
        url: 'http://ha.test:8123',
        token: TOKEN,
        entities: ['light.salon', 'sensor.inconnu'],
      });
      expect(result).toEqual({
        entities: [
          { entityId: 'light.salon', name: 'Salon', state: 'on', unit: null, domain: 'light' },
          {
            entityId: 'sensor.inconnu',
            name: 'sensor.inconnu',
            state: 'unavailable',
            unit: null,
            domain: 'sensor',
          },
        ],
      });
    } finally {
      restore();
    }
  });

  test('401 yields a clear token error and never leaks the token', async () => {
    const { restore } = stubFetch(async () => new Response('Unauthorized', { status: 401 }));
    try {
      const result = await getHomeAssistantEntities({
        url: 'http://ha.test:8123',
        token: TOKEN,
        entities: ['light.salon'],
      });
      expect(result).toEqual({ error: 'Home Assistant rejected the token (401)' });
      expect(JSON.stringify(result)).not.toContain(TOKEN);
    } finally {
      restore();
    }
  });

  test('network failure is a card error via soft(), token absent', async () => {
    const { restore } = stubFetch(async () => {
      throw new Error('connection refused');
    });
    try {
      const result = await getHomeAssistantEntities({
        url: 'http://ha.test:8123',
        token: TOKEN,
        entities: ['light.salon'],
      });
      expect(result).toEqual({ error: 'connection refused' });
      expect(JSON.stringify(result)).not.toContain(TOKEN);
    } finally {
      restore();
    }
  });

  test('empty entity list returns empty without fetching', async () => {
    const { calls, restore } = stubFetch(async () => Response.json({}));
    try {
      expect(
        await getHomeAssistantEntities({
          url: 'http://ha.test:8123',
          token: TOKEN,
          entities: [],
        }),
      ).toEqual({ entities: [] });
      expect(calls).toHaveLength(0);
    } finally {
      restore();
    }
  });

  test('strips trailing slash/query and dedupes entity ids', async () => {
    const { calls, restore } = stubFetch(async () =>
      Response.json({
        entity_id: 'light.salon',
        state: 'off',
        attributes: { friendly_name: 'Salon' },
      }),
    );
    try {
      const result = await getHomeAssistantEntities({
        url: '  http://ha.test:8123/?foo=bar#frag  ',
        token: TOKEN,
        entities: [' light.salon ', 'light.salon', ''],
      });
      expect(calls.map((c) => c.url)).toEqual(['http://ha.test:8123/api/states/light.salon']);
      expect(result).toEqual({
        entities: [
          { entityId: 'light.salon', name: 'Salon', state: 'off', unit: null, domain: 'light' },
        ],
      });
    } finally {
      restore();
    }
  });

  test('max caps how many configured entities are fetched', async () => {
    const { calls, restore } = stubFetch(async (url) =>
      Response.json({
        entity_id: url.split('/').pop(),
        state: 'on',
        attributes: {},
      }),
    );
    try {
      const result = await getHomeAssistantEntities({
        url: 'http://ha.test:8123',
        token: TOKEN,
        entities: ['light.a', 'light.b', 'light.c'],
        max: 2,
      });
      expect(calls).toHaveLength(2);
      expect('entities' in result && result.entities.map((e) => e.entityId)).toEqual([
        'light.a',
        'light.b',
      ]);
    } finally {
      restore();
    }
  });
});
