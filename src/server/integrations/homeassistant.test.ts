import { describe, expect, mock, test } from 'bun:test';
import {
  callHomeAssistantService,
  getHomeAssistantEntities,
  listHomeAssistantEntities,
} from './homeassistant';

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

  test('403 yields a whole-card token error and never leaks the token', async () => {
    const { restore } = stubFetch(async () => new Response('Forbidden', { status: 403 }));
    try {
      const result = await getHomeAssistantEntities({
        url: 'http://ha.test:8123',
        token: TOKEN,
        entities: ['light.salon', 'sensor.temperature'],
      });
      expect(result).toEqual({ error: 'Home Assistant rejected the token (403)' });
      expect(JSON.stringify(result)).not.toContain(TOKEN);
    } finally {
      restore();
    }
  });

  test('a network failure degrades that entity to unavailable, token absent', async () => {
    const { restore } = stubFetch(async () => {
      throw new Error('connection refused');
    });
    try {
      const result = await getHomeAssistantEntities({
        url: 'http://ha.test:8123',
        token: TOKEN,
        entities: ['light.salon'],
      });
      expect(result).toEqual({
        entities: [
          {
            entityId: 'light.salon',
            name: 'light.salon',
            state: 'unavailable',
            unit: null,
            domain: 'light',
          },
        ],
      });
      expect(JSON.stringify(result)).not.toContain(TOKEN);
    } finally {
      restore();
    }
  });

  test('one failing entity (500 / network) does not blank healthy entities', async () => {
    const { restore } = stubFetch(async (url) => {
      if (url.endsWith('/api/states/light.salon')) {
        return Response.json({
          entity_id: 'light.salon',
          state: 'on',
          attributes: { friendly_name: 'Salon' },
        });
      }
      if (url.endsWith('/api/states/sensor.temperature')) {
        return new Response('boom', { status: 500 });
      }
      throw new Error('connection refused');
    });
    try {
      const result = await getHomeAssistantEntities({
        url: 'http://ha.test:8123',
        token: TOKEN,
        entities: ['light.salon', 'sensor.temperature', 'switch.laveuse'],
      });
      expect(result).toEqual({
        entities: [
          { entityId: 'light.salon', name: 'Salon', state: 'on', unit: null, domain: 'light' },
          {
            entityId: 'sensor.temperature',
            name: 'sensor.temperature',
            state: 'unavailable',
            unit: null,
            domain: 'sensor',
          },
          {
            entityId: 'switch.laveuse',
            name: 'switch.laveuse',
            state: 'unavailable',
            unit: null,
            domain: 'switch',
          },
        ],
      });
      expect(JSON.stringify(result)).not.toContain(TOKEN);
    } finally {
      restore();
    }
  });

  test('malformed state payloads degrade per entity, healthy ones still render', async () => {
    const { restore } = stubFetch(async (url) => {
      if (url.endsWith('/api/states/light.salon')) {
        return Response.json({
          entity_id: 'light.salon',
          state: 'on',
          attributes: { friendly_name: 'Salon' },
        });
      }
      if (url.endsWith('/api/states/sensor.humidity')) {
        return new Response('not json', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      // Valid JSON, wrong shape (array instead of a state object).
      return Response.json(['not', 'a', 'state']);
    });
    try {
      const result = await getHomeAssistantEntities({
        url: 'http://ha.test:8123',
        token: TOKEN,
        entities: ['light.salon', 'sensor.humidity', 'switch.laveuse'],
      });
      expect(result).toEqual({
        entities: [
          { entityId: 'light.salon', name: 'Salon', state: 'on', unit: null, domain: 'light' },
          {
            entityId: 'sensor.humidity',
            name: 'sensor.humidity',
            state: 'unavailable',
            unit: null,
            domain: 'sensor',
          },
          {
            entityId: 'switch.laveuse',
            name: 'switch.laveuse',
            state: 'unavailable',
            unit: null,
            domain: 'switch',
          },
        ],
      });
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

  test('list maps, sanitizes, dedupes and sorts by domain then name', async () => {
    const { calls, restore } = stubFetch(async () =>
      Response.json([
        {
          entity_id: 'sensor.temperature',
          state: '21.4',
          attributes: {
            friendly_name: 'Température',
            unit_of_measurement: '°C',
            device_class: 'temperature',
            access_token: 'should-not-leak',
          },
        },
        {
          entity_id: 'light.salon',
          state: 'on',
          attributes: { friendly_name: 'Salon' },
        },
        { entity_id: 'light.kitchen', state: 'off', attributes: {} },
        {
          entity_id: 'light.salon',
          state: 'off',
          attributes: { friendly_name: 'Duplicate' },
        },
        { state: 'on', attributes: { friendly_name: 'No id' } },
        'not-an-object',
      ]),
    );
    try {
      const result = await listHomeAssistantEntities({
        url: 'http://ha.test:8123',
        token: TOKEN,
      });
      expect(result).toEqual({
        count: 3,
        entities: [
          {
            entityId: 'light.kitchen',
            name: 'light.kitchen',
            state: 'off',
            unit: null,
            domain: 'light',
          },
          { entityId: 'light.salon', name: 'Salon', state: 'on', unit: null, domain: 'light' },
          {
            entityId: 'sensor.temperature',
            name: 'Température',
            state: '21.4',
            unit: '°C',
            domain: 'sensor',
            deviceClass: 'temperature',
          },
        ],
      });
      expect(calls.map((c) => c.url)).toEqual(['http://ha.test:8123/api/states']);
      const headers = calls[0].init?.headers as Record<string, string>;
      expect(headers.Authorization).toBe(`Bearer ${TOKEN}`);
      expect(JSON.stringify(result)).not.toContain(TOKEN);
      expect(JSON.stringify(result)).not.toContain('should-not-leak');
    } finally {
      restore();
    }
  });

  test('list rejects bad config and surfaces upstream failures without the token', async () => {
    const cases: Array<{
      handler: () => Promise<Response>;
      url?: string;
      token?: string;
      error: string;
    }> = [
      {
        handler: async () => Response.json({ oops: true }),
        error: 'Home Assistant returned an unexpected response (expected array, received object)',
      },
      {
        handler: async () =>
          new Response('not json', {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        error: 'Home Assistant returned an invalid response (not JSON)',
      },
      {
        handler: async () => new Response('Unauthorized', { status: 401 }),
        error: 'Home Assistant rejected the token (401)',
      },
      {
        handler: async () => new Response('Forbidden', { status: 403 }),
        error: 'Home Assistant rejected the token (403)',
      },
      {
        handler: async () => new Response('boom', { status: 500 }),
        error: 'Home Assistant error: 500',
      },
      {
        handler: async () => {
          throw new Error('connection refused');
        },
        error: 'connection refused',
      },
    ];
    for (const { handler, error } of cases) {
      const { restore } = stubFetch(handler);
      try {
        const result = await listHomeAssistantEntities({
          url: 'http://ha.test:8123',
          token: TOKEN,
        });
        expect(result).toEqual({ error });
        expect(JSON.stringify(result)).not.toContain(TOKEN);
      } finally {
        restore();
      }
    }
    const { calls, restore } = stubFetch(async () => Response.json([]));
    try {
      expect(await listHomeAssistantEntities({ url: 'ftp://ha.test', token: TOKEN })).toEqual({
        error: 'Home Assistant URL is invalid',
      });
      expect(await listHomeAssistantEntities({ url: 'http://ha.test:8123' })).toEqual({
        error: 'Home Assistant token not configured',
      });
      expect(calls).toHaveLength(0);
    } finally {
      restore();
    }
  });

  test('service calls map actions to HA services per domain', async () => {
    const cases: Array<{ entityId: string; action: string; path: string }> = [
      { entityId: 'light.salon', action: 'turn_on', path: '/api/services/light/turn_on' },
      { entityId: 'switch.laveuse', action: 'turn_off', path: '/api/services/switch/turn_off' },
      { entityId: 'fan.plafond', action: 'turn_on', path: '/api/services/fan/turn_on' },
      {
        entityId: 'input_boolean.guest_mode',
        action: 'turn_off',
        path: '/api/services/input_boolean/turn_off',
      },
      {
        entityId: 'automation.morning',
        action: 'turn_on',
        path: '/api/services/automation/turn_on',
      },
      { entityId: 'scene.movie_night', action: 'activate', path: '/api/services/scene/turn_on' },
      { entityId: 'script.cleaning', action: 'activate', path: '/api/services/script/turn_on' },
      { entityId: 'cover.volet', action: 'toggle', path: '/api/services/cover/toggle' },
    ];
    for (const { entityId, action, path } of cases) {
      const { calls, restore } = stubFetch(async () => Response.json([]));
      try {
        const result = await callHomeAssistantService(
          { url: 'http://ha.test:8123/', token: TOKEN },
          entityId,
          action,
        );
        expect(result).toEqual({ ok: true });
        expect(calls).toHaveLength(1);
        expect(calls[0].url).toBe(`http://ha.test:8123${path}`);
        expect(calls[0].init?.method).toBe('POST');
        expect(JSON.parse(String(calls[0].init?.body))).toEqual({ entity_id: entityId });
        const headers = calls[0].init?.headers as Record<string, string>;
        expect(headers.Authorization).toBe(`Bearer ${TOKEN}`);
        expect(headers['Content-Type']).toBe('application/json');
        expect(JSON.stringify(result)).not.toContain(TOKEN);
      } finally {
        restore();
      }
    }
  });

  test('service calls reject disallowed domains, actions and entity ids without fetching', async () => {
    const { calls, restore } = stubFetch(async () => Response.json([]));
    try {
      const cfg = { url: 'http://ha.test:8123', token: TOKEN };
      expect(await callHomeAssistantService(cfg, 'sensor.temperature', 'turn_on')).toEqual({
        error: 'Home Assistant: turn_on is not supported for sensor entities',
      });
      expect(await callHomeAssistantService(cfg, 'scene.movie_night', 'turn_off')).toEqual({
        error: 'Home Assistant: turn_off is not supported for scene entities',
      });
      expect(await callHomeAssistantService(cfg, 'cover.volet', 'turn_on')).toEqual({
        error: 'Home Assistant: turn_on is not supported for cover entities',
      });
      expect(await callHomeAssistantService(cfg, 'automation.morning', 'toggle')).toEqual({
        error: 'Home Assistant: toggle is not supported for automation entities',
      });
      expect(await callHomeAssistantService(cfg, 'light.salon', 'activate')).toEqual({
        error: 'Home Assistant: activate is not supported for light entities',
      });
      expect(await callHomeAssistantService(cfg, 'light.salon', 'explode')).toEqual({
        error: 'Home Assistant: unknown action',
      });
      for (const bad of [
        'light',
        'light.salon/extra',
        'Light.salon',
        'light..salon',
        'light.salon;drop',
      ]) {
        expect(await callHomeAssistantService(cfg, bad, 'turn_on')).toEqual({
          error: 'Home Assistant: invalid entity_id',
        });
      }
      expect(
        await callHomeAssistantService({ url: 'http://ha.test:8123' }, 'light.salon', 'turn_on'),
      ).toEqual({
        error: 'Home Assistant token not configured',
      });
      expect(calls).toHaveLength(0);
    } finally {
      restore();
    }
  });

  test('service calls surface 401/403/500/network failures without the token', async () => {
    const cases: Array<{ handler: () => Promise<Response>; error: string }> = [
      {
        handler: async () => new Response('Unauthorized', { status: 401 }),
        error: 'Home Assistant rejected the token (401)',
      },
      {
        handler: async () => new Response('Forbidden', { status: 403 }),
        error: 'Home Assistant rejected the token (403)',
      },
      {
        handler: async () => new Response('boom', { status: 500 }),
        error: 'Home Assistant service call failed: 500',
      },
      {
        handler: async () => {
          throw new Error('connection refused');
        },
        error: 'Home Assistant service call failed: connection refused',
      },
    ];
    for (const { handler, error } of cases) {
      const { restore } = stubFetch(handler);
      try {
        const result = await callHomeAssistantService(
          { url: 'http://ha.test:8123', token: TOKEN },
          'light.salon',
          'turn_on',
        );
        expect(result).toEqual({ error });
        expect(JSON.stringify(result)).not.toContain(TOKEN);
      } finally {
        restore();
      }
    }
  });

  test('max <= 0 fetches nothing and returns empty', async () => {
    const { calls, restore } = stubFetch(async (url) =>
      Response.json({
        entity_id: url.split('/').pop(),
        state: 'on',
        attributes: {},
      }),
    );
    try {
      for (const max of [0, -2]) {
        expect(
          await getHomeAssistantEntities({
            url: 'http://ha.test:8123',
            token: TOKEN,
            entities: ['light.a', 'light.b'],
            max,
          }),
        ).toEqual({ entities: [] });
      }
      expect(calls).toHaveLength(0);
    } finally {
      restore();
    }
  });
});
