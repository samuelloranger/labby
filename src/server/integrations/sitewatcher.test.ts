import { describe, expect, mock, test } from 'bun:test';
import { getSiteWatcherStatus } from './sitewatcher';

// Shape captured from the public demo status page
// (https://monitoring.kurkov.dev/demo/data?days=1), trimmed to the fields
// the client reads plus the noise (checks/buckets) it must strip.
const DEMO_PAYLOAD = {
  days: 1,
  timezone: 'Europe/Moscow',
  totals: {
    successful: 1224,
    failed: 29,
    unknown: 0,
    sample_count: 1253,
    success_percent: 97.6855546687949,
    failure_percent: 2.314445331205108,
  },
  domains: [
    {
      domain: 'rutube.ru',
      latest_availability: 'available',
      current_state: 'available',
      checks: [{ name: 'http_basic', status: 'OK' }],
      buckets: [{ index: 0, successful: 2, failed: 0 }],
      totals: {
        successful: 250,
        failed: 0,
        unknown: 0,
        sample_count: 250,
        success_percent: 100.0,
        failure_percent: 0.0,
        latency_ms: 149.424,
      },
    },
    {
      domain: 'vc.ru',
      latest_availability: 'unavailable',
      totals: { successful: 236, failed: 10, sample_count: 246, success_percent: 95.93 },
    },
    {
      domain: 'paused.example',
      latest_availability: 'unknown',
      current_state: 'paused',
    },
    {
      domain: 'nodata.example',
      current_state: 'no_recent_data',
      totals: { successful: 0, failed: 0, sample_count: 0, success_percent: null },
    },
    { domain: 'mystery.example' },
    { domain: '' },
    null,
    'not-an-object',
  ],
};

async function withFetch(
  handler: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
  run: () => Promise<void>,
) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = mock(handler) as unknown as typeof fetch;
  try {
    await run();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

describe('SiteWatcher client', () => {
  test('reports missing or invalid config without fetching', async () => {
    expect(await getSiteWatcherStatus({})).toEqual({
      error: 'SiteWatcher URL not configured',
    });
    expect(await getSiteWatcherStatus({ url: '  ' })).toEqual({
      error: 'SiteWatcher URL not configured',
    });
    for (const url of [
      'not a url',
      'ftp://status.example.com/demo',
      'https://user:pass@status.example.com/demo',
    ]) {
      expect(await getSiteWatcherStatus({ url })).toEqual({
        error: 'SiteWatcher URL is invalid',
      });
    }
  });

  test('maps the demo payload and strips upstream noise', async () => {
    const seen: string[] = [];
    await withFetch(
      async (input) => {
        seen.push(String(input));
        return Response.json(DEMO_PAYLOAD);
      },
      async () => {
        const result = await getSiteWatcherStatus({ url: 'https://status.example.com/demo' });
        expect(seen).toEqual(['https://status.example.com/demo/data?days=1']);
        expect('domains' in result).toBe(true);
        if (!('domains' in result)) return;
        expect(result.days).toBe(1);
        expect(result.timezone).toBe('Europe/Moscow');
        expect(result.successPercent).toBeCloseTo(97.6855, 3);
        expect(result.successful).toBe(1224);
        expect(result.failed).toBe(29);
        expect(result.sampleCount).toBe(1253);

        // Nameless and non-object entries are dropped.
        expect(result.domains).toHaveLength(5);
        expect(result.domains[0]).toEqual({
          domain: 'rutube.ru',
          status: 'available',
          successPercent: 100,
          sampleCount: 250,
        });
        // latest_availability alone still maps.
        expect(result.domains[1].status).toBe('unavailable');
        expect(result.domains[1].successPercent).toBeCloseTo(95.93, 2);
        // current_state wins over latest_availability.
        expect(result.domains[2]).toEqual({
          domain: 'paused.example',
          status: 'paused',
          successPercent: null,
          sampleCount: null,
        });
        expect(result.domains[3].status).toBe('no_recent_data');
        expect(result.domains[3].successPercent).toBeNull();
        // No status fields at all degrades to unknown, never a crash.
        expect(result.domains[4].status).toBe('unknown');
      },
    );
  });

  test('snaps the window to 1/7/30 and tolerates a pasted data URL', async () => {
    const cases: Array<{ config: Parameters<typeof getSiteWatcherStatus>[0]; url: string }> = [
      { config: { url: 'https://a.test/demo/', days: 7 }, url: 'https://a.test/demo/data?days=7' },
      {
        config: { url: 'https://a.test/demo', days: '30' },
        url: 'https://a.test/demo/data?days=30',
      },
      { config: { url: 'https://a.test/demo', days: 5 }, url: 'https://a.test/demo/data?days=1' },
      {
        config: { url: 'https://a.test/demo/data?days=30' },
        url: 'https://a.test/demo/data?days=1',
      },
      { config: { url: 'https://a.test/demo/data/' }, url: 'https://a.test/demo/data?days=1' },
      { config: { url: 'http://192.168.1.20:8080' }, url: 'http://192.168.1.20:8080/data?days=1' },
    ];
    for (const { config, url } of cases) {
      const seen: string[] = [];
      await withFetch(
        async (input) => {
          seen.push(String(input));
          return Response.json({ days: 1, totals: {}, domains: [] });
        },
        async () => {
          await getSiteWatcherStatus(config);
          expect(seen).toEqual([url]);
        },
      );
    }
  });

  test('missing totals still render as nulls and an empty list', async () => {
    await withFetch(
      async () => Response.json({ domains: [] }),
      async () => {
        const result = await getSiteWatcherStatus({ url: 'https://a.test/demo' });
        expect(result).toEqual({
          days: 1,
          timezone: null,
          successPercent: null,
          successful: null,
          failed: null,
          sampleCount: null,
          domains: [],
        });
      },
    );
  });

  test('rejects a payload without the domains array instead of showing an empty board', async () => {
    for (const body of [{}, { domains: 'rutube.ru' }, { domains: null }]) {
      await withFetch(
        async () => Response.json(body),
        async () => {
          const result = await getSiteWatcherStatus({ url: 'https://a.test/demo' });
          expect('error' in result && result.error).toStartWith(
            'SiteWatcher returned an unexpected response (domains: ',
          );
        },
      );
    }
  });

  test('derives success percent from counts when the field is absent', async () => {
    await withFetch(
      async () =>
        Response.json({ totals: { successful: 3, failed: 1, sample_count: 4 }, domains: [] }),
      async () => {
        const result = await getSiteWatcherStatus({ url: 'https://a.test/demo' });
        expect('successPercent' in result && result.successPercent).toBe(75);
      },
    );
  });

  test('HTTP and malformed-body failures stay soft errors', async () => {
    await withFetch(
      async () => new Response('unavailable', { status: 503 }),
      async () => {
        expect(await getSiteWatcherStatus({ url: 'https://a.test/demo' })).toEqual({
          error: 'SiteWatcher error: 503',
        });
      },
    );
    await withFetch(
      async () => new Response('<html>not json</html>', { status: 200 }),
      async () => {
        expect(await getSiteWatcherStatus({ url: 'https://a.test/demo' })).toEqual({
          error: 'SiteWatcher returned an invalid response (not JSON)',
        });
      },
    );
    await withFetch(
      async () => Response.json([1, 2, 3]),
      async () => {
        expect(await getSiteWatcherStatus({ url: 'https://a.test/demo' })).toEqual({
          error: 'SiteWatcher returned an unexpected response (expected object, received array)',
        });
      },
    );
    await withFetch(
      async () => {
        throw new Error('connect ECONNREFUSED');
      },
      async () => {
        const result = await getSiteWatcherStatus({ url: 'https://a.test/demo' });
        expect('error' in result).toBe(true);
      },
    );
  });
});
