import { describe, expect, mock, test } from 'bun:test';
import { normalizeBase } from './http';
import { getSeerrRequests } from './seerr';

// Shapes captured from Seerr v3.4.1 upstream source (server/routes/request.ts,
// server/routes/movie.ts, server/routes/tv.ts, server/entity/Media.ts):
// the list joins media rows carrying only tmdbId/tvdbId/mediaType, and the
// movie/tv detail routes return title/name + posterPath.
const RECENT_PAYLOAD = {
  pageInfo: { pages: 9, pageSize: 5, results: 42, page: 1 },
  results: [
    {
      id: 101,
      status: 1,
      type: 'movie',
      is4k: false,
      createdAt: '2026-12-15T10:20:30.000Z',
      requestedBy: {
        id: 2,
        displayName: 'sam',
        username: 'sam',
        email: 'leak-me-not@example.com',
      },
      media: { id: 55, tmdbId: 693134, tvdbId: null, mediaType: 'movie', status: 2 },
      seasons: [],
    },
    {
      id: 102,
      status: 2,
      type: 'tv',
      is4k: false,
      createdAt: '2026-12-14T09:00:00.000Z',
      requestedBy: { id: 3, username: 'alex' },
      media: { id: 56, tmdbId: 1396, tvdbId: 121361, mediaType: 'tv', status: 3 },
      seasons: [{ id: 7, seasonNumber: 1, status: 2 }],
    },
    {
      // Same movie requested again: detail lookup must be deduped.
      id: 103,
      status: 5,
      type: 'movie',
      createdAt: '2026-12-13T08:00:00.000Z',
      requestedBy: { id: 2, displayName: 'sam' },
      media: { id: 55, tmdbId: 693134, tvdbId: null, mediaType: 'movie', status: 5 },
      seasons: [],
    },
    {
      // Unknown numeric status and no tmdbId: placeholder title, no detail call.
      id: 104,
      status: 99,
      createdAt: '2026-12-12T08:00:00.000Z',
      requestedBy: null,
      media: { id: 57, mediaType: 'documentary' },
      seasons: [],
    },
    null,
    'not-an-object',
  ],
  serviceErrors: { radarr: [], sonarr: [] },
};

const PENDING_PAYLOAD = {
  pageInfo: { pages: 3, pageSize: 1, results: 3, page: 1 },
  results: [RECENT_PAYLOAD.results[0]],
  serviceErrors: { radarr: [], sonarr: [] },
};

const MOVIE_DETAIL = {
  id: 693134,
  title: 'Dune: Part Two',
  posterPath: '/1pdfLvkbY9ohJlCjQH2CZjjYVvJ.jpg',
  releaseDate: '2024-03-01',
};

const TV_DETAIL = {
  id: 1396,
  name: 'Breaking Bad',
  posterPath: '/ggFHVNu6YYI5L9pCfOacjizRGt.jpg',
  firstAirDate: '2008-01-20',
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

// Default handler routing by path; `overrides` replaces a route wholesale.
function router(seen: string[], overrides: Record<string, (url: URL) => Promise<Response>> = {}) {
  return async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    seen.push(url.toString());
    const headers = new Headers(init?.headers);
    expect(headers.get('X-Api-Key')).toBe('test-key');
    const path = url.pathname;
    const key = overrides[path];
    if (key) return key(url);
    if (path.endsWith('/api/v1/request')) {
      return Response.json(
        url.searchParams.get('filter') === 'pending' ? PENDING_PAYLOAD : RECENT_PAYLOAD,
      );
    }
    if (path.endsWith('/api/v1/movie/693134')) return Response.json(MOVIE_DETAIL);
    if (path.endsWith('/api/v1/tv/1396')) return Response.json(TV_DETAIL);
    return new Response('not found', { status: 404 });
  };
}

describe('Seerr client', () => {
  test('reports missing or invalid config without fetching', async () => {
    const seen: string[] = [];
    await withFetch(router(seen), async () => {
      expect(await getSeerrRequests({})).toEqual({ error: 'SEERR_URL not configured' });
      expect(await getSeerrRequests({ url: '  ', apiKey: 'test-key' })).toEqual({
        error: 'SEERR_URL not configured',
      });
      expect(await getSeerrRequests({ url: 'http://seerr.test' })).toEqual({
        error: 'SEERR_API_KEY not configured',
      });
      expect(await getSeerrRequests({ url: 'http://seerr.test', apiKey: '  ' })).toEqual({
        error: 'SEERR_API_KEY not configured',
      });
      for (const url of ['not a url', 'ftp://seerr.test', 'https://user:pass@seerr.test']) {
        expect(await getSeerrRequests({ url, apiKey: 'test-key' })).toEqual({
          error: 'SEERR_URL is invalid',
        });
      }
      expect(seen).toEqual([]);
    });
  });

  test('non-string url/apiKey config degrades to not-configured, never throws', async () => {
    const seen: string[] = [];
    await withFetch(router(seen), async () => {
      // Integration config is arbitrary JSON; these must not reach .trim().
      for (const url of [12345, null, {}, ['http://seerr.test']]) {
        expect(
          await getSeerrRequests({ url: url as unknown as string, apiKey: 'test-key' }),
        ).toEqual({ error: 'SEERR_URL not configured' });
      }
      for (const apiKey of [12345, null, {}, ['test-key']]) {
        expect(
          await getSeerrRequests({ url: 'http://seerr.test', apiKey: apiKey as unknown as string }),
        ).toEqual({ error: 'SEERR_API_KEY not configured' });
      }
      expect(seen).toEqual([]);
    });
    // The shared guard behind the url side.
    expect(normalizeBase(' http://seerr.test/ ')).toBe('http://seerr.test');
    expect(normalizeBase(12345 as unknown as string)).toBeNull();
    expect(normalizeBase(undefined)).toBeNull();
  });

  test('displayName that upstream derived from email never reaches the payload', async () => {
    const seen: string[] = [];
    const emailPayload = {
      pageInfo: { pages: 1, pageSize: 5, results: 2, page: 1 },
      results: [
        {
          // No username/plex/jellyfin name: upstream setDisplayName() falls
          // back to email, so displayName IS the address here.
          id: 201,
          status: 1,
          type: 'movie',
          createdAt: '2026-12-15T10:20:30.000Z',
          requestedBy: {
            id: 2,
            displayName: 'leak-me-not@example.com',
            email: 'leak-me-not@example.com',
            username: null,
            plexUsername: null,
            jellyfinUsername: null,
          },
          media: { id: 55, tmdbId: 693134, tvdbId: null, mediaType: 'movie', status: 2 },
          seasons: [],
        },
        {
          // Same derived displayName, but a plex name exists: fall through to
          // it, never the displayName/email.
          id: 202,
          status: 2,
          type: 'tv',
          createdAt: '2026-12-14T09:00:00.000Z',
          requestedBy: {
            id: 3,
            displayName: 'leak-me-not@example.com',
            email: 'leak-me-not@example.com',
            username: null,
            plexUsername: 'plexsam',
            jellyfinUsername: null,
          },
          media: { id: 56, tmdbId: 1396, tvdbId: 121361, mediaType: 'tv', status: 3 },
          seasons: [],
        },
      ],
      serviceErrors: { radarr: [], sonarr: [] },
    };
    await withFetch(
      router(seen, {
        '/api/v1/request': async (url) =>
          Response.json(
            url.searchParams.get('filter') === 'pending' ? PENDING_PAYLOAD : emailPayload,
          ),
      }),
      async () => {
        const result = await getSeerrRequests({ url: 'http://seerr.test', apiKey: 'test-key' });
        expect('requests' in result).toBe(true);
        if (!('requests' in result)) return;
        expect(result.requests).toHaveLength(2);
        expect(result.requests[0].requestedBy).toBeNull();
        expect(result.requests[1].requestedBy).toBe('plexsam');
        expect(JSON.stringify(result)).not.toContain('leak-me-not@example.com');
      },
    );
  });

  test('maps pending count, recent requests, titles and posters', async () => {
    const seen: string[] = [];
    await withFetch(router(seen), async () => {
      const result = await getSeerrRequests({ url: 'http://seerr.test:5055/', apiKey: 'test-key' });
      expect('requests' in result).toBe(true);
      if (!('requests' in result)) return;

      expect(result.pending).toBe(3);
      expect(result.total).toBe(42);
      // Non-object entries are dropped.
      expect(result.requests).toHaveLength(4);

      expect(result.requests[0]).toEqual({
        id: '101',
        title: 'Dune: Part Two',
        mediaType: 'movie',
        status: 'pending',
        requestedBy: 'sam',
        requestedAt: '2026-12-15T10:20:30.000Z',
        posterUrl: 'https://image.tmdb.org/t/p/w185/1pdfLvkbY9ohJlCjQH2CZjjYVvJ.jpg',
      });
      expect(result.requests[1]).toEqual({
        id: '102',
        title: 'Breaking Bad',
        mediaType: 'tv',
        status: 'approved',
        requestedBy: 'alex',
        requestedAt: '2026-12-14T09:00:00.000Z',
        posterUrl: 'https://image.tmdb.org/t/p/w185/ggFHVNu6YYI5L9pCfOacjizRGt.jpg',
      });
      // Duplicate movie reuses the deduped detail lookup.
      expect(result.requests[2].title).toBe('Dune: Part Two');
      expect(result.requests[2].status).toBe('completed');
      // Unknown status/type degrade, never crash.
      expect(result.requests[3]).toEqual({
        id: '104',
        title: 'Unknown title',
        mediaType: 'unknown',
        status: 'unknown',
        requestedBy: null,
        requestedAt: '2026-12-12T08:00:00.000Z',
        posterUrl: null,
      });

      // Requested-by email from upstream must never reach the dashboard.
      expect(JSON.stringify(result)).not.toContain('leak-me-not@example.com');

      const paths = seen.map((u) => new URL(u).pathname + new URL(u).search);
      expect(paths).toContain('/api/v1/request?take=5&skip=0&sort=added&sortDirection=desc');
      expect(paths).toContain('/api/v1/request?filter=pending&take=1&skip=0');
      // One detail fetch per distinct movie, one for tv, none for unknown.
      expect(seen.filter((u) => u.includes('/api/v1/movie/693134'))).toHaveLength(1);
      expect(seen.filter((u) => u.includes('/api/v1/tv/1396'))).toHaveLength(1);
    });
  });

  test('detail failure degrades to a placeholder title for that row only', async () => {
    const seen: string[] = [];
    await withFetch(
      router(seen, {
        '/api/v1/tv/1396': async () => new Response('boom', { status: 500 }),
      }),
      async () => {
        const result = await getSeerrRequests({ url: 'http://seerr.test', apiKey: 'test-key' });
        expect('requests' in result).toBe(true);
        if (!('requests' in result)) return;
        expect(result.requests[0].title).toBe('Dune: Part Two');
        expect(result.requests[1].title).toBe('Unknown series');
        expect(result.requests[1].posterUrl).toBeNull();
        expect(result.requests[1].status).toBe('approved');
      },
    );
  });

  test('pending-count failure still renders the recent list', async () => {
    const seen: string[] = [];
    await withFetch(
      router(seen, {
        '/api/v1/request': async (url) =>
          url.searchParams.get('filter') === 'pending'
            ? new Response('boom', { status: 503 })
            : Response.json(RECENT_PAYLOAD),
      }),
      async () => {
        const result = await getSeerrRequests({ url: 'http://seerr.test', apiKey: 'test-key' });
        expect('requests' in result).toBe(true);
        if (!('requests' in result)) return;
        expect(result.pending).toBeNull();
        expect(result.requests).toHaveLength(4);
      },
    );
  });

  test('clamps max into the recent-list take, keeps LAN and path-prefixed bases', async () => {
    const cases: Array<{
      config: Parameters<typeof getSeerrRequests>[0];
      take: string;
      prefix: string;
    }> = [
      {
        config: { url: 'http://seerr.test', apiKey: 'test-key', max: 999 },
        take: '20',
        prefix: '',
      },
      { config: { url: 'http://seerr.test', apiKey: 'test-key', max: 0 }, take: '1', prefix: '' },
      { config: { url: 'http://seerr.test', apiKey: 'test-key', max: '3' }, take: '3', prefix: '' },
      {
        config: { url: 'http://192.168.1.20:5055/seerr/', apiKey: 'test-key' },
        take: '5',
        prefix: '/seerr',
      },
    ];
    for (const { config, take, prefix } of cases) {
      const seen: string[] = [];
      await withFetch(router(seen), async () => {
        await getSeerrRequests(config);
        const recent = seen.find(
          (u) => new URL(u).pathname.endsWith('/api/v1/request') && !u.includes('filter=pending'),
        );
        expect(recent).toBe(
          `${new URL(config.url as string).origin}${prefix}/api/v1/request?take=${take}&skip=0&sort=added&sortDirection=desc`,
        );
      });
    }
  });

  test('empty results render as zero counts and an empty list', async () => {
    const seen: string[] = [];
    await withFetch(
      router(seen, {
        '/api/v1/request': async (url) =>
          Response.json(
            url.searchParams.get('filter') === 'pending'
              ? { pageInfo: { pages: 0, pageSize: 1, results: 0, page: 1 }, results: [] }
              : { pageInfo: { pages: 0, pageSize: 5, results: 0, page: 1 }, results: [] },
          ),
      }),
      async () => {
        expect(await getSeerrRequests({ url: 'http://seerr.test', apiKey: 'test-key' })).toEqual({
          pending: 0,
          total: 0,
          requests: [],
        });
      },
    );
  });

  test('HTTP and malformed-body failures stay soft errors', async () => {
    const seen: string[] = [];
    await withFetch(
      router(seen, {
        '/api/v1/request': async (url) =>
          url.searchParams.get('filter') === 'pending'
            ? Response.json(PENDING_PAYLOAD)
            : new Response('unavailable', { status: 503 }),
      }),
      async () => {
        expect(await getSeerrRequests({ url: 'http://seerr.test', apiKey: 'test-key' })).toEqual({
          error: 'Seerr error: 503',
        });
      },
    );
    await withFetch(
      router(seen, {
        '/api/v1/request': async (url) =>
          url.searchParams.get('filter') === 'pending'
            ? Response.json(PENDING_PAYLOAD)
            : new Response('<html>not json</html>', { status: 200 }),
      }),
      async () => {
        expect(await getSeerrRequests({ url: 'http://seerr.test', apiKey: 'test-key' })).toEqual({
          error: 'Seerr returned an invalid response',
        });
      },
    );
    await withFetch(
      router(seen, {
        '/api/v1/request': async (url) =>
          url.searchParams.get('filter') === 'pending'
            ? Response.json(PENDING_PAYLOAD)
            : Response.json([1, 2, 3]),
      }),
      async () => {
        expect(await getSeerrRequests({ url: 'http://seerr.test', apiKey: 'test-key' })).toEqual({
          error: 'Seerr returned an invalid response',
        });
      },
    );
    await withFetch(
      async () => {
        throw new Error('connect ECONNREFUSED');
      },
      async () => {
        const result = await getSeerrRequests({ url: 'http://seerr.test', apiKey: 'test-key' });
        expect('error' in result).toBe(true);
      },
    );
  });
});
