import { describe, expect, mock, test } from 'bun:test';
import { normalizeBase } from './http';
import { getSeerrRequests, seerrAction } from './seerr';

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

// One movie request entry with a caller-chosen upstream id / tmdbId, for the
// malformed-id, poster and cache tests below. Each such test uses its own
// base URL (and tmdbIds) because successful detail lookups are cached
// across polls keyed by base + type + tmdbId.
function entryWith(id: unknown, tmdbId: number) {
  return {
    id,
    status: 1,
    type: 'movie',
    createdAt: '2026-12-15T10:20:30.000Z',
    requestedBy: { id: 2, username: 'sam' },
    media: { id: 55, tmdbId, tvdbId: null, mediaType: 'movie', status: 2 },
    seasons: [],
  };
}

function recentWith(results: unknown[]) {
  return {
    pageInfo: { pages: 1, pageSize: results.length, results: results.length, page: 1 },
    results,
    serviceErrors: { radarr: [], sonarr: [] },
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
        linkUrl: 'http://seerr.test:5055/movie/693134?manage=1',
      });
      expect(result.requests[1]).toEqual({
        id: '102',
        title: 'Breaking Bad',
        mediaType: 'tv',
        status: 'approved',
        requestedBy: 'alex',
        requestedAt: '2026-12-14T09:00:00.000Z',
        posterUrl: 'https://image.tmdb.org/t/p/w185/ggFHVNu6YYI5L9pCfOacjizRGt.jpg',
        linkUrl: 'http://seerr.test:5055/tv/1396?manage=1',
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
        linkUrl: null,
      });
      // allowApprove defaults off: no auth/me call, button capability false.
      expect(result.canApprove).toBe(false);
      expect(seen.some((u) => u.includes('/api/v1/auth/me'))).toBe(false);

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
        // Unique base: successful details are cached across polls keyed by
        // base, so this must not reuse another test's cached tv detail.
        const result = await getSeerrRequests({
          url: 'http://seerr-detail-failure.test',
          apiKey: 'test-key',
        });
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
          canApprove: false,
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
          error: 'Seerr returned an invalid response (not JSON)',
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
          error: 'Seerr returned an unexpected response (expected object, received array)',
        });
      },
    );
    await withFetch(
      router(seen, {
        '/api/v1/request': async (url) =>
          url.searchParams.get('filter') === 'pending'
            ? Response.json(PENDING_PAYLOAD)
            : Response.json({ pageInfo: { results: 3 } }),
      }),
      async () => {
        expect(await getSeerrRequests({ url: 'http://seerr.test', apiKey: 'test-key' })).toEqual({
          error:
            'Seerr returned an unexpected response (results: expected array, received undefined)',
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

  test('canApprove follows ADMIN (2) / MANAGE_REQUESTS (16) bits, fail-closed otherwise', async () => {
    const cases: Array<{ me: Record<string, unknown>; canApprove: boolean }> = [
      { me: { id: 1, permissions: 2 }, canApprove: true },
      { me: { id: 1, permissions: 16 }, canApprove: true },
      { me: { id: 1, permissions: 18 }, canApprove: true },
      { me: { id: 1, permissions: 0 }, canApprove: false },
      { me: { id: 1, permissions: 1 }, canApprove: false },
      { me: { id: 1, permissions: -2 }, canApprove: false },
      { me: { id: 1, permissions: 16.9 }, canApprove: false },
      { me: { id: 1, permissions: 32 }, canApprove: false },
      { me: { id: 1, permissions: 16384 }, canApprove: false },
      { me: { id: 1 }, canApprove: false },
      { me: { id: 1, permissions: '16' }, canApprove: false },
      { me: { id: 1, permissions: null }, canApprove: false },
    ];
    for (const { me, canApprove } of cases) {
      const seen: string[] = [];
      await withFetch(
        router(seen, { '/api/v1/auth/me': async () => Response.json(me) }),
        async () => {
          const result = await getSeerrRequests({
            url: 'http://seerr.test',
            apiKey: 'test-key',
            allowApprove: true,
          });
          expect('requests' in result).toBe(true);
          if (!('requests' in result)) return;
          expect(result.canApprove).toBe(canApprove);
          expect(result.requests).toHaveLength(4);
          expect(seen.some((u) => u.includes('/api/v1/auth/me'))).toBe(true);
          // The API key must never carry an impersonation header.
          expect(seen.join(' ')).not.toContain('x-api-user');
        },
      );
    }
  });

  test('auth/me failure only hides approve, the list still renders', async () => {
    for (const handler of [
      async () => new Response('forbidden', { status: 403 }),
      async () => {
        throw new Error('connect ECONNREFUSED');
      },
    ]) {
      const seen: string[] = [];
      await withFetch(router(seen, { '/api/v1/auth/me': handler }), async () => {
        const result = await getSeerrRequests({
          url: 'http://seerr.test',
          apiKey: 'test-key',
          allowApprove: true,
        });
        expect('requests' in result).toBe(true);
        if (!('requests' in result)) return;
        expect(result.canApprove).toBe(false);
        expect(result.requests).toHaveLength(4);
      });
    }
  });

  test('allowApprove off never calls auth/me', async () => {
    for (const allowApprove of [false, undefined, 'true' as unknown as boolean]) {
      const seen: string[] = [];
      await withFetch(router(seen), async () => {
        const result = await getSeerrRequests({
          url: 'http://seerr.test',
          apiKey: 'test-key',
          allowApprove,
        });
        expect('canApprove' in result && result.canApprove).toBe(false);
        expect(seen.some((u) => u.includes('/api/v1/auth/me'))).toBe(false);
      });
    }
  });

  test('deep links build from the validated base for movie/tv, null for unknown, path prefixes kept', async () => {
    const seen: string[] = [];
    await withFetch(router(seen), async () => {
      const result = await getSeerrRequests({
        url: 'http://192.168.1.20:5055/seerr/',
        apiKey: 'test-key',
      });
      expect('requests' in result).toBe(true);
      if (!('requests' in result)) return;
      expect(result.requests[0].linkUrl).toBe(
        'http://192.168.1.20:5055/seerr/movie/693134?manage=1',
      );
      expect(result.requests[1].linkUrl).toBe('http://192.168.1.20:5055/seerr/tv/1396?manage=1');
      expect(result.requests[3].linkUrl).toBeNull();
      // No credentials ever ride along in a link.
      expect(JSON.stringify(result.requests)).not.toContain('test-key');
    });
  });

  test('non-scalar or missing upstream ids fall back to synthetic ids; scalar ids pass through', async () => {
    const seen: string[] = [];
    const tmdbIds = [910001, 910002, 910003, 910004, 910005];
    const overrides: Record<string, (url: URL) => Promise<Response>> = {
      '/api/v1/request': async (url) =>
        Response.json(
          url.searchParams.get('filter') === 'pending'
            ? PENDING_PAYLOAD
            : recentWith([
                entryWith({}, 910001),
                // undefined is dropped by JSON serialization: a missing id.
                entryWith(undefined, 910002),
                entryWith(302, 910003),
                entryWith('req-abc', 910004),
                entryWith('   ', 910005),
              ]),
        ),
    };
    for (const tmdbId of tmdbIds) {
      overrides[`/api/v1/movie/${tmdbId}`] = async () =>
        Response.json({ title: `Movie ${tmdbId}`, posterPath: `/${tmdbId}.jpg` });
    }
    await withFetch(router(seen, overrides), async () => {
      const result = await getSeerrRequests({
        url: 'http://seerr-ids.test',
        apiKey: 'test-key',
      });
      expect('requests' in result).toBe(true);
      if (!('requests' in result)) return;
      expect(result.requests.map((r) => r.id)).toEqual([
        'movie:910001:0',
        'movie:910002:1',
        '302',
        'req-abc',
        'movie:910005:4',
      ]);
      expect(JSON.stringify(result)).not.toContain('[object Object]');
    });
  });

  test('poster URLs: only image.tmdb.org absolute URLs pass; other hosts drop to no poster', async () => {
    const cases = [
      {
        base: 'http://seerr-poster-attacker.test',
        tmdbId: 920001,
        posterPath: 'https://attacker.example/x.gif',
        expected: null,
      },
      {
        base: 'http://seerr-poster-tmdb.test',
        tmdbId: 920002,
        posterPath: 'https://image.tmdb.org/t/p/w185/x.jpg',
        expected: 'https://image.tmdb.org/t/p/w185/x.jpg',
      },
      {
        base: 'http://seerr-poster-relative.test',
        tmdbId: 920003,
        posterPath: '/x.jpg',
        expected: 'https://image.tmdb.org/t/p/w185/x.jpg',
      },
      {
        base: 'http://seerr-poster-http.test',
        tmdbId: 920004,
        posterPath: 'http://image.tmdb.org/t/p/w185/x.jpg',
        expected: null,
      },
    ];
    for (const { base, tmdbId, posterPath, expected } of cases) {
      const seen: string[] = [];
      await withFetch(
        router(seen, {
          '/api/v1/request': async (url) =>
            Response.json(
              url.searchParams.get('filter') === 'pending'
                ? PENDING_PAYLOAD
                : recentWith([entryWith(401, tmdbId)]),
            ),
          [`/api/v1/movie/${tmdbId}`]: async () =>
            Response.json({ title: 'Poster Film', posterPath }),
        }),
        async () => {
          const result = await getSeerrRequests({ url: base, apiKey: 'test-key' });
          expect('requests' in result).toBe(true);
          if (!('requests' in result)) return;
          expect(result.requests).toHaveLength(1);
          expect(result.requests[0].title).toBe('Poster Film');
          expect(result.requests[0].posterUrl).toBe(expected);
        },
      );
    }
  });

  test('tmdbId 0 issues no detail fetch and renders the placeholder', async () => {
    const seen: string[] = [];
    await withFetch(
      router(seen, {
        '/api/v1/request': async (url) =>
          Response.json(
            url.searchParams.get('filter') === 'pending'
              ? PENDING_PAYLOAD
              : recentWith([entryWith(402, 0)]),
          ),
      }),
      async () => {
        const result = await getSeerrRequests({
          url: 'http://seerr-zero.test',
          apiKey: 'test-key',
        });
        expect('requests' in result).toBe(true);
        if (!('requests' in result)) return;
        expect(result.requests[0].title).toBe('Unknown movie');
        expect(result.requests[0].posterUrl).toBeNull();
        expect(result.requests[0].linkUrl).toBeNull();
        expect(seen.some((u) => u.includes('/api/v1/movie/0'))).toBe(false);
      },
    );
  });

  test('successful detail lookups are reused across polls for the same base', async () => {
    const seen: string[] = [];
    let detailCalls = 0;
    await withFetch(
      router(seen, {
        '/api/v1/request': async (url) =>
          Response.json(
            url.searchParams.get('filter') === 'pending'
              ? PENDING_PAYLOAD
              : recentWith([entryWith(501, 930001)]),
          ),
        '/api/v1/movie/930001': async () => {
          detailCalls++;
          return Response.json({ title: 'Cached Film', posterPath: '/cached.jpg' });
        },
      }),
      async () => {
        const config = { url: 'http://seerr-cache.test', apiKey: 'test-key' };
        const first = await getSeerrRequests(config);
        expect('requests' in first && first.requests[0].title).toBe('Cached Film');
        expect(detailCalls).toBe(1);

        const second = await getSeerrRequests(config);
        expect('requests' in second && second.requests[0].title).toBe('Cached Film');
        expect('requests' in second && second.requests[0].posterUrl).toBe(
          'https://image.tmdb.org/t/p/w185/cached.jpg',
        );
        // Second poll reuses the cached detail but still re-lists requests.
        expect(detailCalls).toBe(1);
        expect(seen.filter((u) => u.includes('/api/v1/request?take=')).length).toBe(2);
      },
    );
  });

  test('a failed detail lookup is not cached; the next poll retries it', async () => {
    const seen: string[] = [];
    let detailCalls = 0;
    let failDetail = true;
    await withFetch(
      router(seen, {
        '/api/v1/request': async (url) =>
          Response.json(
            url.searchParams.get('filter') === 'pending'
              ? PENDING_PAYLOAD
              : recentWith([entryWith(502, 930002)]),
          ),
        '/api/v1/movie/930002': async () => {
          detailCalls++;
          return failDetail
            ? new Response('boom', { status: 500 })
            : Response.json({ title: 'Recovered Film', posterPath: '/r.jpg' });
        },
      }),
      async () => {
        const config = { url: 'http://seerr-cache-fail.test', apiKey: 'test-key' };
        const first = await getSeerrRequests(config);
        expect('requests' in first && first.requests[0].title).toBe('Unknown movie');
        expect('requests' in first && first.requests[0].posterUrl).toBeNull();
        expect(detailCalls).toBe(1);

        failDetail = false;
        const second = await getSeerrRequests(config);
        expect('requests' in second && second.requests[0].title).toBe('Recovered Film');
        expect(detailCalls).toBe(2);
      },
    );
  });

  test('detail cache is keyed by base: different instances do not share entries', async () => {
    const seen: string[] = [];
    const detailCallsByHost = new Map<string, number>();
    await withFetch(
      router(seen, {
        '/api/v1/request': async (url) =>
          Response.json(
            url.searchParams.get('filter') === 'pending'
              ? PENDING_PAYLOAD
              : recentWith([entryWith(503, 930003)]),
          ),
        '/api/v1/movie/930003': async (url) => {
          detailCallsByHost.set(url.hostname, (detailCallsByHost.get(url.hostname) ?? 0) + 1);
          return Response.json({
            title: url.hostname === 'seerr-cache-a.test' ? 'From A' : 'From B',
            posterPath: '/shared.jpg',
          });
        },
      }),
      async () => {
        const a = await getSeerrRequests({ url: 'http://seerr-cache-a.test', apiKey: 'test-key' });
        expect('requests' in a && a.requests[0].title).toBe('From A');

        const b = await getSeerrRequests({ url: 'http://seerr-cache-b.test', apiKey: 'test-key' });
        expect('requests' in b && b.requests[0].title).toBe('From B');

        const aAgain = await getSeerrRequests({
          url: 'http://seerr-cache-a.test',
          apiKey: 'test-key',
        });
        expect('requests' in aAgain && aAgain.requests[0].title).toBe('From A');
        expect(detailCallsByHost.get('seerr-cache-a.test')).toBe(1);
        expect(detailCallsByHost.get('seerr-cache-b.test')).toBe(1);
      },
    );
  });
});

describe('Seerr approve action', () => {
  const enabled = { url: 'http://seerr.test:5055', apiKey: 'test-key', allowApprove: true };

  test('POSTs approve with X-Api-Key when enabled, for string and numeric ids', async () => {
    for (const id of ['101', 102]) {
      const seen: Array<{ url: string; method: string; key: string | null }> = [];
      await withFetch(
        async (input, init) => {
          seen.push({
            url: String(input),
            method: init?.method ?? 'GET',
            key: new Headers(init?.headers).get('X-Api-Key'),
          });
          return Response.json({ id: Number(id), status: 2 });
        },
        async () => {
          expect(await seerrAction(enabled, id)).toEqual({ ok: true });
        },
      );
      expect(seen).toEqual([
        {
          url: `http://seerr.test:5055/api/v1/request/${id}/approve`,
          method: 'POST',
          key: 'test-key',
        },
      ]);
    }
  });

  test('refuses without fetching when quick approve is disabled', async () => {
    let calls = 0;
    await withFetch(
      async () => {
        calls++;
        return Response.json({});
      },
      async () => {
        for (const allowApprove of [false, undefined, 'true' as unknown as boolean]) {
          const result = await seerrAction(
            { url: 'http://seerr.test', apiKey: 'test-key', allowApprove },
            '101',
          );
          expect('error' in result).toBe(true);
        }
      },
    );
    expect(calls).toBe(0);
  });

  test('refuses invalid request ids without fetching', async () => {
    let calls = 0;
    await withFetch(
      async () => {
        calls++;
        return Response.json({});
      },
      async () => {
        for (const id of [0, -1, 1.5, '0', '-3', '1.5', 'abc', '', null, undefined, {}, []]) {
          const result = await seerrAction(enabled, id);
          expect('error' in result).toBe(true);
        }
      },
    );
    expect(calls).toBe(0);
  });

  test('non-ok upstream and thrown fetch stay soft errors carrying the status', async () => {
    await withFetch(
      async () => new Response('forbidden', { status: 403 }),
      async () => {
        expect(await seerrAction(enabled, '101')).toEqual({
          error: 'Seerr approve failed: 403',
        });
      },
    );
    await withFetch(
      async () => {
        throw new Error('connect ECONNREFUSED');
      },
      async () => {
        const result = await seerrAction(enabled, '101');
        expect('error' in result).toBe(true);
        if ('error' in result) expect(result.error).toContain('connect ECONNREFUSED');
      },
    );
  });

  test('non-string url/apiKey config degrades to not-configured, never throws', async () => {
    let calls = 0;
    await withFetch(
      async () => {
        calls++;
        return Response.json({});
      },
      async () => {
        expect(
          await seerrAction(
            { url: 12345 as unknown as string, apiKey: 'test-key', allowApprove: true },
            '101',
          ),
        ).toEqual({ error: 'SEERR_URL not configured' });
        expect(
          await seerrAction(
            { url: 'http://seerr.test', apiKey: 12345 as unknown as string, allowApprove: true },
            '101',
          ),
        ).toEqual({ error: 'SEERR_API_KEY not configured' });
        expect(
          await seerrAction(
            { url: 'https://user:pass@seerr.test', apiKey: 'test-key', allowApprove: true },
            '101',
          ),
        ).toEqual({ error: 'SEERR_URL is invalid' });
      },
    );
    expect(calls).toBe(0);
  });
});
