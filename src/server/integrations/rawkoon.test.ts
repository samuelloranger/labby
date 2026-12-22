import { describe, expect, mock, test } from 'bun:test';
import type { RawkoonPayload } from '../types';
import type { RawkoonConfig } from './rawkoon';
import { getRawkoonSummary } from './rawkoon';

describe('Rawkoon client', () => {
  test('reports missing config', async () => {
    expect(await getRawkoonSummary({})).toEqual({ error: 'RAWKOON_URL not configured' });
    expect(await getRawkoonSummary({ url: 'http://rawkoon.test' })).toEqual({
      error: 'RAWKOON_API_KEY not configured',
    });
  });

  test('maps summary payload', async () => {
    const config: RawkoonConfig = { url: 'http://rawkoon.test/', apiKey: 'key123' };
    // Same shape as Rawkoon's buildLabbySummary (apps/api/src/routes/labby/summary.ts).
    const payload: RawkoonPayload = {
      upcoming: [
        {
          id: 'movie:1',
          title: 'Movie',
          date: '2026-12-22',
          posterUrl: 'https://image.tmdb.org/t/p/w342/a.jpg',
        },
        { id: 'tv:2', title: 'Series', date: null },
      ],
      rss: { status: 'ok', releasesFound: 100, releasesGrabbed: 0, nextRunAt: null },
    };

    const originalFetch = globalThis.fetch;
    globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      expect(url).toBe('http://rawkoon.test/api/labby/summary');
      const headers = init?.headers as Record<string, string>;
      expect(headers['x-api-key']).toBe('key123');
      return Response.json(payload);
    }) as unknown as typeof fetch;

    const result = await getRawkoonSummary(config);
    globalThis.fetch = originalFetch;

    expect(result).toEqual(payload);
  });

  test('reports a response that breaks the contract instead of passing it on', async () => {
    const rss = { status: 'ok', releasesFound: null, releasesGrabbed: null, nextRunAt: null };
    const originalFetch = globalThis.fetch;
    try {
      for (const body of [
        {},
        { upcoming: [] },
        { rss },
        { upcoming: [{ id: 1, title: 'Movie', date: null }], rss },
        { upcoming: [], rss: { ...rss, status: 'success' } },
      ]) {
        globalThis.fetch = mock(async () => Response.json(body)) as unknown as typeof fetch;
        expect(await getRawkoonSummary({ url: 'http://rawkoon.test', apiKey: 'key' })).toEqual({
          error: 'Rawkoon returned an invalid response',
        });
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('returns error on non-ok response', async () => {
    const config: RawkoonConfig = { url: 'http://rawkoon.test', apiKey: 'key' };

    const originalFetch = globalThis.fetch;
    globalThis.fetch = mock(
      async () => new Response('fail', { status: 502 }),
    ) as unknown as typeof fetch;

    const result = await getRawkoonSummary(config);
    globalThis.fetch = originalFetch;

    expect(result).toEqual({ error: 'Rawkoon error: 502' });
  });

  test('returns error when fetch throws', async () => {
    const config: RawkoonConfig = { url: 'http://rawkoon.test', apiKey: 'key' };

    const originalFetch = globalThis.fetch;
    globalThis.fetch = mock(async () => {
      throw new Error('unreachable');
    }) as unknown as typeof fetch;

    const result = await getRawkoonSummary(config);
    globalThis.fetch = originalFetch;

    expect(result).toEqual({ error: 'unreachable' });
  });
});
