import { describe, expect, mock, test } from 'bun:test';
import type { ArrConfig } from './arr';
import { getArrSummary } from './arr';

describe('Arr client', () => {
  test('reports missing config', async () => {
    expect(await getArrSummary({}, 'radarr')).toEqual({ error: 'RADARR_URL not configured' });
    expect(await getArrSummary({ url: 'http://radarr.test' }, 'radarr')).toEqual({
      error: 'RADARR_API_KEY not configured',
    });
    expect(await getArrSummary({}, 'sonarr')).toEqual({ error: 'SONARR_URL not configured' });
  });

  test('maps radarr summary', async () => {
    const config: ArrConfig = { url: 'http://radarr.test/', apiKey: 'arr-key' };

    const originalFetch = globalThis.fetch;
    globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = init?.headers as Record<string, string>;
      expect(headers['X-Api-Key']).toBe('arr-key');

      if (url.includes('/api/v3/system/status')) {
        return Response.json({ version: '5.0.0' });
      }
      if (url.includes('/api/v3/queue')) {
        return Response.json({ totalRecords: 3 });
      }
      if (url.includes('/api/v3/wanted/missing')) {
        return Response.json({ totalRecords: 1 });
      }
      if (url.includes('/api/v3/calendar')) {
        return Response.json([
          {
            id: 10,
            title: 'Movie',
            inCinemas: '2026-07-01T00:00:00Z',
            status: 'announced',
            images: [{ coverType: 'poster', remoteUrl: 'https://img/poster.jpg' }],
          },
        ]);
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;

    const result = await getArrSummary(config, 'radarr');
    globalThis.fetch = originalFetch;

    expect('version' in result).toBe(true);
    if ('version' in result) {
      expect(result.version).toBe('5.0.0');
      expect(result.queue).toBe(3);
      expect(result.missing).toBe(1);
      expect(result.upcoming[0].title).toBe('Movie');
      // The date alone: as an instant it would show a day early west of UTC.
      expect(result.upcoming[0].date).toBe('2026-07-01');
      expect(result.upcoming[0].posterUrl).toBe('https://img/poster.jpg');
    }
  });

  test('maps sonarr episode calendar entries', async () => {
    const config: ArrConfig = { url: 'http://sonarr.test', apiKey: 'key' };

    const originalFetch = globalThis.fetch;
    globalThis.fetch = mock(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/system/status')) return Response.json({ version: '4.0' });
      if (url.includes('/queue')) return Response.json({ records: [] });
      if (url.includes('/wanted/missing')) return Response.json({ totalRecords: 0 });
      if (url.includes('/calendar')) {
        return Response.json([
          {
            id: 1,
            seasonNumber: 1,
            episodeNumber: 2,
            airDateUtc: '2026-07-02',
            series: {
              title: 'Series',
              images: [{ coverType: 'poster', remoteUrl: 'https://img/ep.jpg' }],
            },
          },
        ]);
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;

    const result = await getArrSummary(config, 'sonarr');
    globalThis.fetch = originalFetch;

    expect('upcoming' in result).toBe(true);
    if ('upcoming' in result) {
      expect(result.upcoming[0].title).toContain('Series');
      expect(result.upcoming[0].title).toContain('S01E02');
    }
  });

  test('asks Sonarr for embedded series but leaves Radarr calendar parameters alone', async () => {
    const seen: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mock(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      seen.push(url.toString());
      if (url.pathname.endsWith('/system/status')) return Response.json({ version: '4.0' });
      if (url.pathname.endsWith('/queue')) return Response.json({ records: [] });
      if (url.pathname.endsWith('/wanted/missing')) return Response.json({ totalRecords: 0 });
      if (url.pathname.endsWith('/calendar')) {
        if (url.hostname === 'sonarr.test') {
          expect(url.searchParams.get('includeSeries')).toBe('true');
          return Response.json([
            {
              id: 1,
              seasonNumber: 1,
              episodeNumber: 2,
              airDateUtc: '2026-07-02',
              series: { title: 'Real Series Title' },
            },
          ]);
        }
        expect(url.searchParams.has('includeSeries')).toBe(false);
        return Response.json([]);
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;

    try {
      const radarr = await getArrSummary({ url: 'http://radarr.test', apiKey: 'key' }, 'radarr');
      const sonarr = await getArrSummary({ url: 'http://sonarr.test', apiKey: 'key' }, 'sonarr');
      expect('upcoming' in radarr && radarr.upcoming).toEqual([]);
      expect('upcoming' in sonarr && sonarr.upcoming[0].title).toBe('Real Series Title S01E02');
    } finally {
      globalThis.fetch = originalFetch;
    }
    expect(
      seen.some((u) => u.startsWith('http://radarr.test') && u.includes('includeSeries')),
    ).toBe(false);
  });

  test('returns error on failed status fetch', async () => {
    const config: ArrConfig = { url: 'http://radarr.test', apiKey: 'key' };

    const originalFetch = globalThis.fetch;
    globalThis.fetch = mock(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/system/status')) return new Response('fail', { status: 503 });
      return Response.json({});
    }) as unknown as typeof fetch;

    const result = await getArrSummary(config, 'radarr');
    globalThis.fetch = originalFetch;

    expect(result).toEqual({ error: 'radarr error: 503' });
  });

  test('returns error when fetch throws', async () => {
    const config: ArrConfig = { url: 'http://radarr.test', apiKey: 'key' };

    const originalFetch = globalThis.fetch;
    globalThis.fetch = mock(async () => {
      throw new Error('arr down');
    }) as unknown as typeof fetch;

    const result = await getArrSummary(config, 'radarr');
    globalThis.fetch = originalFetch;

    expect(result).toEqual({ error: 'arr down' });
  });
});

describe('Arr response validation', () => {
  const config: ArrConfig = { url: 'http://radarr.test', apiKey: 'key' };

  async function summaryWith(
    bodies: Record<string, unknown>,
    kind: 'radarr' | 'sonarr' = 'radarr',
  ) {
    const all: Record<string, unknown> = {
      '/api/v3/system/status': { version: '5.0.0' },
      '/api/v3/queue': { totalRecords: 0 },
      '/api/v3/wanted/missing': { totalRecords: 0 },
      '/api/v3/calendar': [],
      ...bodies,
    };
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mock(async (input: RequestInfo | URL) => {
      const body = all[new URL(String(input)).pathname];
      return typeof body === 'string' ? new Response(body) : Response.json(body);
    }) as unknown as typeof fetch;
    try {
      return await getArrSummary(config, kind);
    } finally {
      globalThis.fetch = originalFetch;
    }
  }

  test('names the field that does not match', async () => {
    expect(await summaryWith({ '/api/v3/calendar': [{ id: 1, name: 'Renamed' }] })).toEqual({
      error:
        'radarr returned an unexpected response (0.title: expected string, received undefined)',
    });
    expect(await summaryWith({ '/api/v3/calendar': { records: [] } })).toEqual({
      error: 'radarr returned an unexpected response (expected array, received object)',
    });
    expect(await summaryWith({ '/api/v3/queue': {} })).toEqual({
      error: 'radarr returned an unexpected response (totalRecords: missing)',
    });
  });

  test('reports a page that is not JSON', async () => {
    expect(await summaryWith({ '/api/v3/system/status': '<html>login</html>' })).toEqual({
      error: 'radarr returned an invalid response (not JSON)',
    });
  });

  test('does not hide a malformed missing count as unknown', async () => {
    expect(await summaryWith({ '/api/v3/wanted/missing': { total: 4 } })).toEqual({
      error:
        'radarr returned an unexpected response (totalRecords: expected number, received undefined)',
    });
  });

  test('accepts extra fields, nulls and a series left out of the calendar', async () => {
    const result = await summaryWith(
      {
        '/api/v3/system/status': { appName: 'Sonarr' },
        '/api/v3/calendar': [
          { id: 1, seasonNumber: 1, episodeNumber: 2, airDateUtc: null, images: null, extra: {} },
        ],
      },
      'sonarr',
    );
    expect(result).toEqual({
      version: null,
      queue: 0,
      missing: 0,
      upcoming: [
        { id: '1', title: 'Unknown series S01E02', date: null, status: '', posterUrl: undefined },
      ],
    });
  });
});
