import { afterEach, describe, expect, mock, test } from 'bun:test';
import { getAdGuardStats } from './adguard';
import { getBeszelSystems } from './beszel';
import { listContainers } from './docker-client';
import { getEmbySessions } from './emby';
import { getHackerNews } from './hackernews';
import { getJellyfinRecent, getJellyfinSessions } from './jellyfin';
import { getOpenWeather } from './openweather';
import { getPlexRecent, getPlexSessions } from './plex';
import { getQBittorrentTorrents } from './qbittorrent';
import { getRedditPosts } from './reddit';
import { getSabnzbdQueue } from './sabnzbd';
import { getSpeedtestSummary } from './speedtest';
import { getTransmissionTorrents } from './transmission';

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

function respond(body: (url: string) => unknown): void {
  globalThis.fetch = mock(async (input: RequestInfo | URL) =>
    Response.json(body(String(input))),
  ) as unknown as typeof fetch;
}

const url = 'http://upstream.test';

// [label in the error, call, sparse-but-valid body]. The sparse bodies carry
// only what each client requires, plus a field it has never heard of.
const clients: Array<[string, () => Promise<object>, (url: string) => unknown]> = [
  [
    'AdGuard',
    () => getAdGuardStats({ url }),
    () => ({ num_dns_queries: 0, num_blocked_filtering: 0, protection_enabled: true, extra: 1 }),
  ],
  [
    'Beszel',
    () => getBeszelSystems({ url, token: 't' }),
    (u) =>
      u.includes('/systems/')
        ? {
            items: [
              { id: 'a', info: null, extra: 1 },
              { id: 'b', info: {} },
            ],
          }
        : { items: [{ id: 'd', attributes: null, temp: null }] },
  ],
  [
    'Docker',
    () => listContainers({ roHost: url }),
    () => [{ Id: 'a', Names: [], Image: 'i', State: 'created', Status: 's', extra: 1 }],
  ],
  ['Emby', () => getEmbySessions({ url, apiKey: 'k' }), () => [{ Id: 's', extra: 1 }]],
  [
    'Jellyfin',
    () => getJellyfinSessions({ url, apiKey: 'k' }),
    () => [{ Id: 's', PlayState: null }],
  ],
  [
    'Jellyfin',
    () => getJellyfinRecent({ url, apiKey: 'k' }),
    () => ({ Items: [{ Id: 'a', Type: 'Movie', ProductionYear: null }], extra: 1 }),
  ],
  // An idle server or an empty library sends the envelope alone.
  ['Plex', () => getPlexSessions({ url, token: 't' }), () => ({ MediaContainer: { size: 0 } })],
  ['Plex', () => getPlexRecent({ url, token: 't' }), () => ({ MediaContainer: { size: 0 } })],
  [
    'qBittorrent',
    () => getQBittorrentTorrents({ url }),
    () => [{ hash: 'h', name: 'n', state: 'stalledDL', progress: 0, extra: 1 }],
  ],
  [
    'SABnzbd',
    () => getSabnzbdQueue({ url, apiKey: 'k' }),
    () => ({ queue: { slots: [{ nzo_id: 'n', filename: 'f', extra: 1 }] } }),
  ],
  [
    'Transmission',
    () => getTransmissionTorrents({ url }),
    () => ({
      result: 'success',
      arguments: { torrents: [{ name: 'n', status: 0, percentDone: 0, extra: 1 }] },
    }),
  ],
  [
    'OpenWeather',
    () => getOpenWeather({ apiKey: 'k', city: 'c' }),
    (u) => (u.includes('/forecast') ? { list: [] } : { main: { temp: 1 }, extra: 1 }),
  ],
  [
    'Hacker News',
    () => getHackerNews(),
    () => ({ hits: [{ objectID: '1', title: null, url: null, points: null }], extra: 1 }),
  ],
  ['Reddit', () => getRedditPosts({ subreddits: ['a'] }), () => ({ data: null, extra: 1 })],
  [
    'Speedtest Tracker',
    () => getSpeedtestSummary({ url, apiToken: 't' }),
    () => ({ data: [{ id: 1, download: null, upload: null, ping: null }], extra: 1 }),
  ],
];

describe('upstream response validation', () => {
  test.each(clients)('%s rejects a wrong-shaped body', async (label, call) => {
    respond(() => ({ unexpected: true }));
    const result = (await call()) as { error?: string };
    expect(result.error).toStartWith(`${label} returned an unexpected response (`);
  });

  test.each(clients)('%s accepts a sparse body with extra fields', async (_label, call, sparse) => {
    respond(sparse);
    expect(await call()).not.toHaveProperty('error');
  });

  test('a Transmission failure keeps its own reason', async () => {
    respond(() => ({ result: 'unrecognized method', arguments: {} }));
    expect(await getTransmissionTorrents({ url })).toEqual({ error: 'unrecognized method' });
  });

  test('never echoes upstream values', async () => {
    respond(() => [{ Id: 'a', Names: 'super-secret', Image: 'i', State: 's', Status: 's' }]);
    const result = (await listContainers({ roHost: url })) as { error: string };
    expect(result.error).not.toContain('super-secret');
  });
});
