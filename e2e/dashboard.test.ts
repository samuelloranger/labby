// End-to-end smoke test driven by Playwright under bun's test runner (no extra
// deps — `playwright` is already in devDependencies, chromium already installed).
//
//   bun test e2e/dashboard.test.ts                 # spawns a local instance
//   LABBY_E2E_URL=https://labby.example bun test e2e/  # test the live platform
//
// What it guards:
//  - the SPA shell renders and the page never throws an uncaught error
//  - every widget reaches a terminal state (no card stuck on its skeleton)
//  - a network failure (unreachable monitor site) degrades to a "down" state,
//    not a crash or an infinite spinner
//  - integration data endpoints stay 200 and serve identical payloads on repeat
//    hits when polled in quick succession

import { existsSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { type Browser, chromium, type Page } from 'playwright';
import { PALETTES, resolveConcreteTheme } from '../src/web/src/lib/theme';

const EXTERNAL = process.env.LABBY_E2E_URL;
const PORT = 8099;
const BASE = EXTERNAL ?? `http://localhost:${PORT}`;
const E2E_DB = join(tmpdir(), `labby-e2e-${process.pid}.db`);

// Skip cleanly where no browser is installed (fresh clone / CI / Docker build)
// so the unit suite under `bun test` never breaks on a missing chromium.
let hasBrowser = false;
try {
  hasBrowser = existsSync(chromium.executablePath());
} catch {
  hasBrowser = false;
}
const e2e = hasBrowser ? test : test.skip;
// Tests that create/delete integrations must never run against a live target
// (LABBY_E2E_URL) — that would mutate its config and restart its scheduler.
const e2eLocalOnly = hasBrowser && !EXTERNAL ? test : test.skip;

let server: ReturnType<typeof Bun.spawn> | null = null;
let browser: Browser;
let hnIntegrationId: number | null = null;

async function waitForServer(url: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (res.ok) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`server at ${url} never became ready`);
}

beforeAll(async () => {
  if (!hasBrowser) return;
  if (!EXTERNAL) {
    try {
      unlinkSync(E2E_DB);
    } catch {
      /* fresh */
    }
    server = Bun.spawn(['bun', 'run', 'src/server/index.ts'], {
      cwd: new URL('..', import.meta.url).pathname,
      env: {
        ...process.env,
        LABBY_PORT: String(PORT),
        LABBY_DB_PATH: E2E_DB,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
  }
  try {
    await waitForServer(BASE);
  } catch (e) {
    if (server) {
      console.error('server stdout:', await new Response(server.stdout).text());
      console.error('server stderr:', await new Response(server.stderr).text());
    }
    throw e;
  }

  if (!EXTERNAL) {
    await fetch(`${BASE}/api/integrations/1`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Reachability',
        type: 'monitor',
        enabled: true,
        refreshSeconds: 30,
        config: {
          sites: [
            {
              title: 'Unreachable',
              url: 'https://nope.invalid.example',
              checkUrl: 'http://127.0.0.1:1',
              icon: 'lucide:server',
            },
          ],
        },
      }),
    });

    await fetch(`${BASE}/api/integrations/3`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Launcher',
        type: 'monitor',
        enabled: true,
        refreshSeconds: 30,
        config: {
          sites: [
            {
              title: 'Unreachable',
              checkUrl: 'http://127.0.0.1:1',
              icon: 'lucide:server',
            },
          ],
        },
      }),
    });

    const hnRes = await fetch(`${BASE}/api/integrations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'HN E2E',
        type: 'hackernews',
        enabled: true,
        refreshSeconds: 240,
        config: {},
      }),
    });
    const hnRow = await hnRes.json();
    hnIntegrationId = hnRow.id;
  } else {
    const rows = await (await fetch(`${BASE}/api/integrations`)).json();
    const hn = rows.find((r: { type: string }) => r.type === 'hackernews');
    hnIntegrationId = hn?.id ?? null;
  }

  browser = await chromium.launch();
});

afterAll(async () => {
  await browser?.close();
  server?.kill();
  if (!EXTERNAL) {
    try {
      unlinkSync(E2E_DB);
    } catch {
      /* gone */
    }
  }
});

e2e('dashboard renders without uncaught errors and every widget reaches a terminal state', async () => {
  const page = await browser.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));

  await page.goto(BASE, { waitUntil: 'load' });

  // shell rendered
  await page.locator('.card').first().waitFor({ state: 'visible', timeout: 10_000 });

  // no widget left spinning on its skeleton
  await page.waitForFunction(() => document.querySelectorAll('.skeleton').length === 0, null, {
    timeout: 15_000,
  });

  // a fatal client error (the kind that blanks the board) must not happen.
  // favicon/asset 404s are console noise, not page crashes — only pageerror is fatal.
  expect(pageErrors).toEqual([]);

  await page.close();
}, 30_000);

e2e('Jellyfin card shows recently added media and scrolls the poster strip', async () => {
  const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
  const recent = Array.from({ length: 8 }, (_, i) => ({
    id: String(i),
    kind: i % 2 ? 'tv' : 'movie',
    title: `Title ${i + 1}`,
    subtitle: i % 2 ? 'S01E01 · Pilot' : '2026',
    addedAt: new Date().toISOString(),
  }));
  await page.route('**/api/integrations', (route) =>
    route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify([{ id: 99, name: 'Jellyfin', type: 'jellyfin', config: {}, enabled: true, refreshSeconds: 30, position: 0 }]),
    }),
  );
  await page.route('**/api/integrations/99/data', (route) =>
    route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({ sessions: [], playing: 0, recent }),
    }),
  );
  await page.goto(BASE, { waitUntil: 'load' });
  await page.locator('.recent-item').first().waitFor({ state: 'visible' });
  expect(await page.locator('.recent-item').count()).toBe(8);
  expect(await page.getByText('No active sessions').isVisible()).toBe(true);
  const track = page.locator('.recent-track');
  await page.getByRole('button', { name: 'Scroll recent media right' }).click();
  await page.waitForFunction(() => (document.querySelector('.recent-track')?.scrollLeft ?? 0) > 0);
  expect(await track.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
  await page.close();
});

e2e('Rawkoon card counts every upcoming release and shows each on its own day', async () => {
  // West of UTC on purpose: a bare date must not slip to the day before.
  const page = await browser.newPage({
    viewport: { width: 1000, height: 800 },
    locale: 'en-US',
    timezoneId: 'America/Toronto',
  });
  await page.route('**/api/integrations', (route) =>
    route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify([
        { id: 99, name: 'Rawkoon', type: 'rawkoon', config: { max: 2 }, enabled: true, refreshSeconds: 60, position: 0 },
      ]),
    }),
  );
  await page.route('**/api/integrations/99/data', (route) =>
    route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        upcoming: [22, 23, 24].map((d) => ({ id: `movie:${d}`, title: `Movie ${d}`, date: `2026-12-${d}` })),
        rss: { status: 'ok', releasesFound: 100, releasesGrabbed: 0, nextRunAt: null },
      }),
    }),
  );
  await page.goto(BASE, { waitUntil: 'load' });
  const card = page.locator('.card', { hasText: 'RSS grabs' }).first();
  await card.locator('.mini-row').first().waitFor({ state: 'visible', timeout: 10_000 });
  expect(await card.locator('.mini-row b').allTextContents()).toEqual(['Dec 22', 'Dec 23']);
  expect(await card.locator('.gauge .v').first().textContent()).toBe('3');
  await page.close();
});

e2e('Seerr card shows pending/total, clamps max=0 to one row, and falls back when a poster fails', async () => {
  // Pin locale/timezone: the meta line's local date must not roll with the
  // runner's TZ (e.g. Pacific/Kiritimati pushes Dec 15 10:20Z to Dec 16).
  const page = await browser.newPage({
    viewport: { width: 1000, height: 800 },
    locale: 'en-US',
    timezoneId: 'America/Toronto',
  });
  const linkUrls: Record<number, string> = {
    1: 'http://seerr.test:5055/movie/693134?manage=1',
    2: 'http://seerr.test:5055/tv/1396?manage=1',
    3: 'http://seerr.test:5055/movie/329865?manage=1',
  };
  const mk = (id: number, title: string, status: string) => ({
    id: String(id),
    title,
    mediaType: id % 2 ? 'movie' : 'tv',
    status,
    requestedBy: 'sam',
    requestedAt: '2026-12-15T10:20:30.000Z',
    posterUrl: 'https://image.tmdb.org/t/p/w185/broken-poster.jpg',
    linkUrl: linkUrls[id],
  });
  const payload = {
    pending: 2,
    total: 17,
    canApprove: true,
    requests: [mk(1, 'Dune: Part Two', 'pending'), mk(2, 'Breaking Bad', 'approved'), mk(3, 'Arrival', 'declined')],
  };
  await page.route('**/api/integrations', (route) =>
    route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify([
        // max=0 must clamp to 1 like the server: one row plus "+2 more",
        // never zero rows with a bogus "+3 more".
        { id: 99, name: 'Seerr', type: 'seerr', config: { max: 0 }, enabled: true, refreshSeconds: 60, position: 0 },
      ]),
    }),
  );
  await page.route('**/api/integrations/99/data', (route) =>
    route.fulfill({ contentType: 'application/json', body: JSON.stringify(payload) }),
  );
  // Poster host 404s: the img error path must swap in the fallback icon.
  await page.route('https://image.tmdb.org/**', (route) =>
    route.fulfill({ status: 404, body: 'nope' }),
  );
  const approvePosts: Array<Record<string, unknown> | null> = [];
  await page.route('**/api/integrations/99/action/approve', async (route) => {
    approvePosts.push(route.request().postDataJSON() as Record<string, unknown>);
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true }) });
  });
  await page.goto(BASE, { waitUntil: 'load' });

  const card = page.locator('.card', { hasText: 'Pending requests' }).first();
  await card.getByText('Dune: Part Two', { exact: true }).waitFor({ state: 'visible', timeout: 10_000 });
  expect(await card.locator('.seerr-row').count()).toBe(1);
  expect(await card.getByText('+2 more', { exact: true }).isVisible()).toBe(true);
  const expectedDate = new Date(payload.requests[0].requestedAt).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    timeZone: 'America/Toronto',
  });
  expect(
    await card.getByText(`Movie · Requested by sam · ${expectedDate}`, { exact: true }).isVisible(),
  ).toBe(true);
  expect(await card.getByText('Pending', { exact: true }).isVisible()).toBe(true);

  const gauges = await card.locator('.gauge .v').allTextContents();
  expect(gauges).toEqual(['2', '17']);

  // Poster 404 → img replaced by the Film fallback icon, title stays.
  await page.waitForFunction(
    () => document.querySelector('.seerr-poster img') === null,
    null,
    { timeout: 10_000 },
  );
  expect(await card.locator('.seerr-poster svg').count()).toBe(1);
  expect(await card.getByText('Dune: Part Two', { exact: true }).isVisible()).toBe(true);

  // Title deep-links into Seerr's manage panel for that title, new tab.
  const titleLink = card.getByRole('link', { name: 'Dune: Part Two' });
  expect(await titleLink.getAttribute('href')).toBe('http://seerr.test:5055/movie/693134?manage=1');
  expect(await titleLink.getAttribute('target')).toBe('_blank');
  expect(await titleLink.getAttribute('rel')).toContain('noreferrer');

  // The one visible row is pending and canApprove is true: Approve shows.
  const approve = card.getByRole('button', { name: 'Approve request for Dune: Part Two' });
  expect(await approve.count()).toBe(1);
  await approve.click();
  await page.waitForFunction(
    () => document.querySelector('.seerr-approve') === null,
    null,
    { timeout: 10_000 },
  );
  expect(approvePosts).toEqual([{ args: ['1'] }]);
  // Optimistic flip: the row reads Approved until live data agrees.
  expect(await card.getByText('Approved', { exact: true }).isVisible()).toBe(true);
  await page.close();
});

e2e('Seerr Approve shows only on pending rows, and never when canApprove is false', async () => {
  const page = await browser.newPage({
    viewport: { width: 1000, height: 800 },
    locale: 'en-US',
    timezoneId: 'America/Toronto',
  });
  const mk = (id: string, title: string, mediaType: string, status: string, linkUrl: string | null) => ({
    id,
    title,
    mediaType,
    status,
    requestedBy: 'sam',
    requestedAt: '2026-12-15T10:20:30.000Z',
    posterUrl: null,
    linkUrl,
  });
  let canApprove = true;
  const requests = [
    mk('11', 'Pending Film', 'movie', 'pending', 'http://seerr.test:5055/movie/693134?manage=1'),
    mk('12', 'Done Series', 'tv', 'approved', 'http://seerr.test:5055/tv/1396?manage=1'),
    mk('13', 'Mystery Title', 'unknown', 'declined', null),
    // Synthetic server id for a row whose upstream payload had no id: never
    // approvable, so it must not render an Approve button even when pending.
    mk('movie:693134:3', 'Synthetic Film', 'movie', 'pending', 'http://seerr.test:5055/movie/693134?manage=1'),
  ];
  await page.route('**/api/integrations', (route) =>
    route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify([
        { id: 99, name: 'Seerr', type: 'seerr', config: { max: 5 }, enabled: true, refreshSeconds: 60, position: 0 },
      ]),
    }),
  );
  await page.route('**/api/integrations/99/data', (route) =>
    route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({ pending: 3, total: 4, canApprove, requests }),
    }),
  );
  // Approve action fails here: the row must revert and say why, inline.
  await page.route('**/api/integrations/99/action/approve', (route) =>
    route.fulfill({
      status: 502,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'Seerr approve failed: 503' }),
    }),
  );
  await page.goto(BASE, { waitUntil: 'load' });

  const card = page.locator('.card', { hasText: 'Pending requests' }).first();
  await card.getByText('Pending Film', { exact: true }).waitFor({ state: 'visible', timeout: 10_000 });
  expect(await card.locator('.seerr-row').count()).toBe(4);

  // Approve on the pending row only — not the approved/declined rows, and
  // not the pending row with a synthetic (non-numeric) id. Each button's
  // accessible name carries its title so rows are distinguishable.
  expect(await card.getByRole('button', { name: /Approve request for/ }).count()).toBe(1);
  const pendingApprove = card.getByRole('button', { name: 'Approve request for Pending Film' });
  expect(await pendingApprove.getAttribute('aria-label')).toBe('Approve request for Pending Film');
  expect(await card.locator('.seerr-row', { hasText: 'Done Series' }).getByRole('button').count()).toBe(0);
  expect(await card.locator('.seerr-row', { hasText: 'Synthetic Film' }).getByRole('button').count()).toBe(0);
  expect(
    await card.locator('.seerr-row', { hasText: 'Done Series' }).getByRole('link').getAttribute('href'),
  ).toBe('http://seerr.test:5055/tv/1396?manage=1');
  // No linkUrl → plain text title, no anchor.
  expect(await card.locator('.seerr-row', { hasText: 'Mystery Title' }).getByRole('link').count()).toBe(0);

  // Failed approve: server error surfaces inline on the row, the optimistic
  // flip reverts to Pending, and the button is usable again.
  await pendingApprove.click();
  const pendingRow = card.locator('.seerr-row', { hasText: 'Pending Film' });
  await pendingRow.getByRole('alert').waitFor({ state: 'visible', timeout: 10_000 });
  expect(await pendingRow.getByRole('alert').innerText()).toContain('Seerr approve failed: 503');
  expect(await pendingRow.getByText('Pending', { exact: true }).isVisible()).toBe(true);
  expect(await pendingApprove.count()).toBe(1);
  expect(await pendingApprove.isEnabled()).toBe(true);

  // canApprove false (setting off or permission missing): no button anywhere.
  canApprove = false;
  await page.reload({ waitUntil: 'load' });
  await card.getByText('Pending Film', { exact: true }).waitFor({ state: 'visible', timeout: 10_000 });
  expect(await card.getByRole('button', { name: /Approve request/ }).count()).toBe(0);
  await page.close();
});

e2e('Home Assistant widget keeps long states inside their rows without hiding names', async () => {
  const page = await browser.newPage();
  const entities = [
    { entityId: 'sensor.bin', name: 'État long', state: 'Collecte des matières recyclables prévue mercredi matin' },
    { entityId: 'sensor.code', name: 'Code', state: 'x'.repeat(100) },
  ].map((entity) => ({ ...entity, unit: null, domain: 'sensor' }));
  await page.route('**/api/integrations', (route) =>
    route.fulfill({
      json: [{ id: 97, name: 'Maison', type: 'homeassistant', config: {}, enabled: true, refreshSeconds: 20, position: 0 }],
    }),
  );
  await page.route('**/api/integrations/97/data', (route) => route.fulfill({ json: { entities } }));

  for (const viewport of [
    { width: 1280, height: 900 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(viewport);
    await page.goto(BASE, { waitUntil: 'load' });
    for (const { name } of entities) {
      const row = page.locator('.row', { hasText: name });
      const bounds = await row.evaluate((el) => ({
        nameWidth: el.querySelector('.name')?.clientWidth ?? 0,
        overflow: el.scrollWidth - el.clientWidth,
      }));
      expect(bounds.nameWidth).toBeGreaterThan(0);
      expect(bounds.overflow).toBeLessThanOrEqual(0);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
  }
  await page.close();
});

e2e('Home Assistant widget renders controls only for controllable domains and surfaces action failures', async () => {
  const page = await browser.newPage();
  const payload = {
    entities: [
      { entityId: 'light.salon', name: 'Salon', state: 'off', unit: null, domain: 'light' },
      {
        entityId: 'sensor.temperature',
        name: 'Température',
        state: '21.4',
        unit: '°C',
        domain: 'sensor',
        deviceClass: 'temperature',
      },
      { entityId: 'switch.laveuse', name: 'Laveuse', state: 'on', unit: null, domain: 'switch' },
      { entityId: 'scene.movie_night', name: 'Soirée cinéma', state: '2026-12-22T18:00:00', unit: null, domain: 'scene' },
      { entityId: 'light.gone', name: 'light.gone', state: 'unavailable', unit: null, domain: 'light' },
    ],
  };
  const actionPosts: Array<{ action: string; args: unknown }> = [];
  let failActions = false;

  await page.route('**/api/integrations', (route) =>
    route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify([
        { id: 97, name: 'Maison', type: 'homeassistant', config: { max: 10 }, enabled: true, refreshSeconds: 20, position: 0 },
      ]),
    }),
  );
  await page.route('**/api/integrations/97/data', (route) =>
    route.fulfill({ contentType: 'application/json', body: JSON.stringify(payload) }),
  );
  await page.route('**/api/integrations/97/action/*', async (route) => {
    const action = route.request().url().split('/').pop() ?? '';
    actionPosts.push({ action, args: JSON.parse(route.request().postData() || '{}').args });
    if (failActions) {
      await route.fulfill({
        status: 502,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Home Assistant rejected the token (401)' }),
      });
      return;
    }
    const entityId = (JSON.parse(route.request().postData() || '{}').args as string[])[0];
    const entity = payload.entities.find((e) => e.entityId === entityId);
    if (entity && action === 'turn_on') entity.state = 'on';
    if (entity && action === 'turn_off') entity.state = 'off';
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true }) });
  });

  await page.goto(BASE, { waitUntil: 'load' });
  const card = page.locator('.card', { hasText: 'Maison' }).first();
  await card.getByText('Salon', { exact: true }).waitFor({ state: 'visible', timeout: 10_000 });

  // Controls by domain: turn-on for the off light, turn-off for the on
  // switch, Activate for the scene; none for the sensor or unavailable rows.
  const turnOnSalon = card.getByRole('button', { name: 'Turn on Salon' });
  expect(await turnOnSalon.count()).toBe(1);
  expect(await card.getByRole('button', { name: 'Turn off Laveuse' }).count()).toBe(1);
  expect(await card.getByRole('button', { name: 'Activate Soirée cinéma' }).count()).toBe(1);
  expect(await card.locator('.row', { hasText: 'Température' }).getByRole('button').count()).toBe(0);
  expect(await card.locator('.row', { hasText: 'light.gone' }).getByRole('button').count()).toBe(0);

  // Successful action posts the entity id; after reload the flipped live
  // state renders the opposite control.
  await turnOnSalon.click();
  for (let i = 0; i < 50 && actionPosts.length === 0; i++) {
    await new Promise((r) => setTimeout(r, 100));
  }
  expect(actionPosts).toEqual([{ action: 'turn_on', args: ['light.salon'] }]);
  payload.entities[0].state = 'on';
  await page.reload({ waitUntil: 'load' });
  await card.getByText('Salon', { exact: true }).waitFor({ state: 'visible', timeout: 10_000 });
  expect(await card.getByRole('button', { name: 'Turn off Salon' }).count()).toBe(1);

  // Failed action: error surfaces in the card, last good data stays.
  failActions = true;
  await card.getByRole('button', { name: 'Turn off Salon' }).click();
  const alert = card.getByRole('alert');
  await alert.waitFor({ state: 'visible', timeout: 10_000 });
  expect(await alert.innerText()).toContain('Home Assistant rejected the token (401)');
  expect(await card.getByText('Salon', { exact: true }).isVisible()).toBe(true);
  expect(await card.getByRole('button', { name: 'Turn off Salon' }).isEnabled()).toBe(true);
  await page.close();
});

e2eLocalOnly('a failed refresh keeps last data visible, marks it stale and recovers on retry', async () => {
  let healthy = true;
  const upstream = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname !== '/data') return new Response('not found', { status: 404 });
      if (!healthy) return new Response('upstream unavailable', { status: 503 });
      return Response.json({
        days: 1,
        totals: { successful: 9, failed: 1, sample_count: 10, success_percent: 90 },
        domains: [
          {
            domain: 'example.test',
            current_state: 'available',
            totals: { success_percent: 90, sample_count: 10 },
          },
        ],
      });
    },
  });
  const name = 'Stale Widget E2E';
  let id: number | null = null;
  try {
    const createRes = await fetch(`${BASE}/api/integrations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name,
        type: 'sitewatcher',
        enabled: true,
        refreshSeconds: 300,
        config: { url: `http://127.0.0.1:${upstream.port}` },
      }),
    });
    expect(createRes.status).toBe(200);
    id = ((await createRes.json()) as { id: number }).id;

    const page = await browser.newPage();
    try {
      const channel = `int:${id}`;
      await page.addInitScript((target) => {
        const w = window as any;
        w.__labbySseSubscribed = false;
        const proto = w.EventSource?.prototype;
        if (!proto) return;
        const add = proto.addEventListener;
        proto.addEventListener = function (type: string, listener: any, options?: any) {
          if (type === target) w.__labbySseSubscribed = true;
          return add.call(this, type, listener, options);
        };
        const remove = proto.removeEventListener;
        proto.removeEventListener = function (type: string, listener: any, options?: any) {
          if (type === target) w.__labbySseSubscribed = false;
          return remove.call(this, type, listener, options);
        };
      }, channel);

      // Wait for the inline snapshot to carry this row so the first-connect
      // bootstrap fetch is skipped and cannot race the failed refresh below.
      let snapshotReady = false;
      for (let i = 0; i < 100 && !snapshotReady; i++) {
        const html = await (await fetch(BASE)).text();
        snapshotReady = html.includes(`"${channel}"`);
        if (!snapshotReady) await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(snapshotReady).toBe(true);

      await page.goto(BASE, { waitUntil: 'load' });
      const card = page.locator('.card', { hasText: name }).first();
      await card.getByText('example.test', { exact: true }).waitFor({ state: 'visible', timeout: 10_000 });
      await page.waitForFunction(() => (window as any).__labbySseSubscribed === true, null, {
        timeout: 10_000,
      });
      expect(await card.getByRole('alert').count()).toBe(0);

      healthy = false;
      await fetch(`${BASE}/api/integrations/${id}/refresh`, { method: 'POST' });
      const alert = card.getByRole('alert');
      await alert.waitFor({ state: 'visible', timeout: 10_000 });
      expect(await alert.innerText()).toContain('SiteWatcher error: 503');
      expect(await card.getByText('example.test', { exact: true }).isVisible()).toBe(true);

      // Heal upstream and use the widget's retry action to recover.
      healthy = true;
      await card.getByRole('button', { name: /Retry/ }).click();
      await alert.waitFor({ state: 'detached', timeout: 10_000 });
      expect(await card.getByText('example.test', { exact: true }).isVisible()).toBe(true);
    } finally {
      await page.close();
    }
  } finally {
    if (id !== null) await fetch(`${BASE}/api/integrations/${id}`, { method: 'DELETE' });
    upstream.stop(true);
  }
}, 40_000);

e2eLocalOnly('Home Assistant picker loads entities and saves the selection into config entities', async () => {
  const page = await browser.newPage();
  const name = 'HA Picker E2E';
  let pickerBody: any = null;
  await page.route('**/api/integrations/homeassistant/entities', async (route) => {
    pickerBody = JSON.parse(route.request().postData() || '{}');
    await route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        count: 3,
        entities: [
          { entityId: 'light.salon', name: 'Salon', state: 'off', unit: null, domain: 'light' },
          {
            entityId: 'sensor.temperature',
            name: 'Température',
            state: '21.4',
            unit: '°C',
            domain: 'sensor',
            deviceClass: 'temperature',
          },
          { entityId: 'switch.laveuse', name: 'Laveuse', state: 'on', unit: null, domain: 'switch' },
        ],
      }),
    });
  });
  try {
    await page.goto(`${BASE}/#settings`, { waitUntil: 'load' });
    await page.locator('.type-pick', { hasText: 'Home Assistant' }).first().click();
    const dialog = page.locator('dialog[open]');
    await dialog.waitFor({ state: 'visible', timeout: 5_000 });
    await dialog.locator('#int-name').fill(name);
    await dialog.locator('#f-url').fill('http://127.0.0.1:18123');
    await dialog.locator('#f-token').fill('e2e-picker-token');

    await dialog.getByRole('button', { name: /Load devices from Home Assistant/ }).click();
    await dialog.locator('.ha-entity-row', { hasText: 'light.salon' }).waitFor({
      state: 'visible',
      timeout: 10_000,
    });
    expect(await dialog.locator('.ha-entity-row').count()).toBe(3);
    expect(pickerBody).toEqual({ url: 'http://127.0.0.1:18123', token: 'e2e-picker-token' });

    // Search narrows the list; clearing restores it.
    await dialog.locator('#ha-search').fill('laveuse');
    expect(await dialog.locator('.ha-entity-row').count()).toBe(1);
    await dialog.locator('#ha-search').fill('');

    // Checking rows adds entity_ids to the same list the chips edit.
    await dialog.locator('.ha-entity-row', { hasText: 'light.salon' }).locator('input[type="checkbox"]').check();
    await dialog.locator('.ha-entity-row', { hasText: 'switch.laveuse' }).locator('input[type="checkbox"]').check();
    expect(await dialog.locator('.tag', { hasText: 'light.salon' }).count()).toBe(1);
    expect(await dialog.locator('.tag', { hasText: 'switch.laveuse' }).count()).toBe(1);

    const saveRequest = page.waitForRequest(
      (req) => req.url().endsWith('/api/integrations') && req.method() === 'POST',
      { timeout: 10_000 },
    );
    await dialog.getByRole('button', { name: 'Save' }).click();
    const payload = (await saveRequest).postDataJSON() as {
      type: string;
      config: Record<string, unknown>;
    };
    expect(payload.type).toBe('homeassistant');
    expect(payload.config.entities).toEqual(['light.salon', 'switch.laveuse']);
    await dialog.waitFor({ state: 'detached', timeout: 10_000 });
  } finally {
    await page.close();
    const rows = (await (await fetch(`${BASE}/api/integrations`)).json()) as Array<{
      id: number;
      name: string;
    }>;
    for (const row of rows.filter((r) => r.name === name)) {
      await fetch(`${BASE}/api/integrations/${row.id}`, { method: 'DELETE' });
    }
  }
}, 30_000);

e2eLocalOnly('Settings form renders Allow quick approve unchecked by default and saves it checked', async () => {
  const page = await browser.newPage();
  const name = 'Seerr Form E2E';
  try {
    await page.goto(`${BASE}/#settings`, { waitUntil: 'load' });
    await page.locator('.type-pick', { hasText: 'Seerr' }).first().waitFor({
      state: 'visible',
      timeout: 10_000,
    });
    await page.locator('.type-pick', { hasText: 'Seerr' }).first().click();

    const dialog = page.locator('dialog[open]');
    await dialog.waitFor({ state: 'visible', timeout: 5_000 });
    const allowApprove = dialog.getByLabel('Allow quick approve');
    // Generic boolean field: default off when adding a new Seerr integration.
    expect(await allowApprove.isChecked()).toBe(false);

    await dialog.locator('#int-name').fill(name);
    await dialog.locator('#f-url').fill('http://127.0.0.1:5055');
    await dialog.locator('#f-apiKey').fill('e2e-key');
    await allowApprove.check();
    expect(await allowApprove.isChecked()).toBe(true);

    const saveRequest = page.waitForRequest(
      (req) => req.url().endsWith('/api/integrations') && req.method() === 'POST',
      { timeout: 10_000 },
    );
    await dialog.getByRole('button', { name: 'Save' }).click();
    const payload = (await saveRequest).postDataJSON() as {
      type: string;
      config: Record<string, unknown>;
    };
    expect(payload.type).toBe('seerr');
    expect(payload.config.allowApprove).toBe(true);
    await dialog.waitFor({ state: 'detached', timeout: 10_000 });

    // Reopening the saved row for edit shows the checkbox checked.
    const card = page.locator('.svc-card', { hasText: name }).first();
    await card.waitFor({ state: 'visible', timeout: 10_000 });
    await card.getByRole('button', { name: 'Edit' }).click();
    const editDialog = page.locator('dialog[open]');
    await editDialog.waitFor({ state: 'visible', timeout: 5_000 });
    expect(await editDialog.getByLabel('Allow quick approve').isChecked()).toBe(true);
    await editDialog.getByRole('button', { name: 'Cancel' }).click();
    await editDialog.waitFor({ state: 'detached', timeout: 5_000 });
  } finally {
    await page.close();
    // Clean up the integration the form created (by name, whatever state
    // the test stopped in) so reruns start from the seeded board.
    const rows = (await (await fetch(`${BASE}/api/integrations`)).json()) as Array<{
      id: number;
      name: string;
    }>;
    for (const row of rows.filter((r) => r.name === name)) {
      await fetch(`${BASE}/api/integrations/${row.id}`, { method: 'DELETE' });
    }
  }
}, 30_000);

e2eLocalOnly('Integration save failures surface inside the open dialog, not behind the backdrop', async () => {
  const existingName = 'Dup Name E2E';
  const newName = 'Dup Name E2E Fixed';
  const createRes = await fetch(`${BASE}/api/integrations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: existingName,
      type: 'seerr',
      enabled: true,
      refreshSeconds: 60,
      config: { url: 'http://127.0.0.1:5055', apiKey: 'e2e-key' },
    }),
  });
  expect(createRes.status).toBe(200);

  const page = await browser.newPage();
  let savePosts = 0;
  page.on('request', (req) => {
    if (req.url().endsWith('/api/integrations') && req.method() === 'POST') savePosts++;
  });
  try {
    await page.goto(`${BASE}/#settings`, { waitUntil: 'load' });
    await page.locator('.type-pick', { hasText: 'Seerr' }).first().click();
    const dialog = page.locator('dialog[open]');
    await dialog.waitFor({ state: 'visible', timeout: 5_000 });
    await dialog.locator('#int-name').fill(existingName);
    await dialog.locator('#f-url').fill('http://127.0.0.1:5055');
    await dialog.locator('#f-apiKey').fill('e2e-key');

    // Duplicate name: 409 lands inside the dialog, input survives, and no
    // page-level alert renders behind the modal backdrop.
    await dialog.getByRole('button', { name: 'Save' }).click();
    const alert = dialog.getByRole('alert').first();
    await alert.waitFor({ state: 'visible', timeout: 10_000 });
    expect(await alert.innerText()).toContain('already exists');
    expect(await dialog.isVisible()).toBe(true);
    expect(await dialog.locator('#int-name').inputValue()).toBe(existingName);
    expect(await page.locator('.settings-page .state-msg.error').count()).toBe(0);

    // Refresh below the minimum is caught in the form before any request.
    await dialog.locator('#int-name').fill(newName);
    await dialog.locator('#int-refresh').fill('0');
    const postsBefore = savePosts;
    await dialog.getByRole('button', { name: 'Save' }).click();
    await dialog.getByText('Refresh must be at least 5 seconds').waitFor({
      state: 'visible',
      timeout: 5_000,
    });
    expect(savePosts).toBe(postsBefore);
    expect(await dialog.isVisible()).toBe(true);

    // Fixing both fields saves and closes the dialog.
    await dialog.locator('#int-refresh').fill('60');
    await dialog.getByRole('button', { name: 'Save' }).click();
    await dialog.waitFor({ state: 'detached', timeout: 10_000 });
  } finally {
    await page.close();
    const rows = (await (await fetch(`${BASE}/api/integrations`)).json()) as Array<{
      id: number;
      name: string;
    }>;
    for (const row of rows.filter((r) => r.name === existingName || r.name === newName)) {
      await fetch(`${BASE}/api/integrations/${row.id}`, { method: 'DELETE' });
    }
  }
}, 30_000);

e2eLocalOnly('editing a field flagged by a save error dismisses it without stealing focus', async () => {
  const existingName = 'Edit Fix E2E';
  const fixedName = 'Edit Fix E2E XY';
  const createRes = await fetch(`${BASE}/api/integrations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: existingName,
      type: 'seerr',
      enabled: true,
      refreshSeconds: 60,
      config: { url: 'http://127.0.0.1:5055', apiKey: 'e2e-key' },
    }),
  });
  expect(createRes.status).toBe(200);

  const page = await browser.newPage();
  const bannerFocused = () =>
    page.waitForFunction(() => document.activeElement?.classList.contains('form-error'), null, {
      timeout: 10_000,
    });
  try {
    await page.goto(`${BASE}/#settings`, { waitUntil: 'load' });
    await page.locator('.type-pick', { hasText: 'Seerr' }).first().click();
    const dialog = page.locator('dialog[open]');
    await dialog.waitFor({ state: 'visible', timeout: 5_000 });
    await dialog.locator('#int-name').fill(existingName);
    await dialog.locator('#f-url').fill('http://127.0.0.1:5055');
    await dialog.locator('#f-apiKey').fill('e2e-key');

    // Duplicate name (409): banner + inline error show, focus goes to the banner.
    await dialog.getByRole('button', { name: 'Save' }).click();
    await dialog.locator('.form-error').waitFor({ state: 'visible', timeout: 10_000 });
    await bannerFocused();

    // Editing an unrelated field must not dismiss the still-relevant error.
    await dialog.locator('#f-url').click();
    await page.keyboard.press('End');
    await page.keyboard.type('/x', { delay: 40 });
    expect(await dialog.locator('.form-error').isVisible()).toBe(true);
    expect(await dialog.locator('#err-name').isVisible()).toBe(true);

    // Regression (#74): typing in the flagged field keeps every character,
    // focus stays in the field, and the stale error clears.
    await dialog.locator('#int-name').click();
    await page.keyboard.press('End');
    await page.keyboard.type(' XY', { delay: 40 });
    expect(await dialog.locator('#int-name').inputValue()).toBe(fixedName);
    await page.waitForFunction(() => document.querySelector('.form-error') === null, null, {
      timeout: 5_000,
    });
    expect(await dialog.locator('#err-name').count()).toBe(0);
    expect(await page.evaluate(() => document.activeElement?.id)).toBe('int-name');

    // Refresh past the timer max (400): a NEW save error focuses the banner
    // again, and typing the fix keeps focus in the Refresh field.
    await dialog.locator('#int-refresh').fill('2147484');
    await dialog.getByRole('button', { name: 'Save' }).click();
    await dialog.locator('.form-error').waitFor({ state: 'visible', timeout: 10_000 });
    expect(await dialog.locator('.form-error').innerText()).toContain('at most 2147483 seconds');
    await bannerFocused();
    await dialog.locator('#int-refresh').click();
    await page.keyboard.press('Control+a');
    await page.keyboard.type('60', { delay: 40 });
    expect(await dialog.locator('#int-refresh').inputValue()).toBe('60');
    await page.waitForFunction(() => document.querySelector('.form-error') === null, null, {
      timeout: 5_000,
    });
    expect(await dialog.locator('#err-refreshSeconds').count()).toBe(0);
    expect(await page.evaluate(() => document.activeElement?.id)).toBe('int-refresh');

    // Both fields fixed: saving now succeeds and closes the dialog.
    await dialog.getByRole('button', { name: 'Save' }).click();
    await dialog.waitFor({ state: 'detached', timeout: 10_000 });
  } finally {
    await page.close();
    const rows = (await (await fetch(`${BASE}/api/integrations`)).json()) as Array<{
      id: number;
      name: string;
    }>;
    for (const row of rows.filter((r) => r.name === existingName || r.name === fixedName)) {
      await fetch(`${BASE}/api/integrations/${row.id}`, { method: 'DELETE' });
    }
  }
}, 30_000);

e2e('C411 Progress shows XP, avatars, retained stars and nullable classes on desktop and phone', async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const pageErrors: string[] = [];
  page.on('pageerror', e => pageErrors.push(e.message));
  const inactive = { star: false, questsCompleted: 0, questsTotal: 0 };
  let payload: Record<string, unknown> = {
    username: 'C411 member', avatarUrl: 'https://c411.org/uploads/avatars/member.png',
    level: 37, xpIntoLevel: 310, xpToNextLevel: 239, updatedAt: Date.now(), zen: 1840,
    uploaded: 6000, downloaded: 2000, ratio: 3, downloadAllowed: true, blockedReason: null,
    freeleech: false, freeleechSources: [], team: null,
    class: { slug: 'tanker', effectiveSlug: 'tanker', foundation: 'seed', treeBonusBp: 250,
      progress: { questsCompleted: 7, questsTotal: 20, stars: 1, grade: { tier: 'bronze', level: 4 } },
      voies: { seed: { star: true, questsCompleted: 7, questsTotal: 20 }, upload: inactive, specialization: inactive, competitivity: inactive } },
  };
  try {
    await page.route('**/api/integrations', route => route.fulfill({
      contentType: 'application/json', body: JSON.stringify([
        { id: 999991, name: 'C411', type: 'c411', config: {}, enabled: true, refreshSeconds: 300, position: 0 },
      ]),
    }));
    await page.route('**/api/integrations/999991/data', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify(payload) }));
    await page.route('**/api/integrations/999991/c411-avatar*', route => route.fulfill({
      contentType: 'image/png', body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNoaGgAAAMEAYFL09IQAAAAAElFTkSuQmCC', 'base64'),
    }));
    await page.goto(BASE);
    const card = page.locator('.c411');
    await card.getByText('C411 member', { exact: true }).waitFor();
    expect(await card.getByText('Tanker · Bronze IV', { exact: true }).isVisible()).toBe(true);
    expect(await card.getByText('239 XP to go', { exact: true }).isVisible()).toBe(true);
    expect(await card.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('310');
    expect(await card.getByRole('progressbar').getAttribute('aria-valuemax')).toBe('549');
    await page.waitForFunction(() => (document.querySelector('.c411 img.avatar') as HTMLImageElement)?.naturalWidth > 0);
    expect(await card.locator('img.avatar').getAttribute('src')).toContain('/api/integrations/999991/c411-avatar');
    expect(await card.getByRole('img', { name: 'C411', exact: true }).getAttribute('src')).toBe('/icons/c411.png');
    const themes = PALETTES.flatMap(([palette]) => [
      resolveConcreteTheme('light', palette, false), resolveConcreteTheme('dark', palette, true),
    ]);
    const themeFailures = await page.evaluate((themeIds) => {
      const root = document.documentElement;
      const original = ['data-theme', 'data-density', 'data-glass'].map(key => [key, root.getAttribute(key)] as const);
      const reference = document.createElement('section');
      reference.className = 'card';
      const accent = document.createElement('span');
      accent.style.color = 'var(--accent-ink)';
      accent.style.backgroundColor = 'var(--accent)';
      reference.append(accent);
      document.querySelector('.grid')!.append(reference);
      const motion = document.createElement('style');
      motion.textContent = '* { transition: none !important; animation: none !important; }';
      document.head.append(motion);
      const widget = document.querySelector('.c411')!;
      const properties = ['background-color', 'background-image', 'backdrop-filter', 'border-top-color', 'border-top-width', 'border-radius', 'box-shadow', 'padding-top', 'padding-left', 'color', 'font-family', 'font-size'];
      const failures: Array<{ theme: string; density: string; glass: string; properties: string[] }> = [];
      try {
        for (const theme of themeIds) for (const density of ['default', 'compact']) for (const glass of ['on', 'off']) {
          root.dataset.theme = theme;
          root.dataset.density = density;
          root.dataset.glass = glass;
          const actual = getComputedStyle(widget), expected = getComputedStyle(reference);
          const mismatches = properties.filter(property => actual.getPropertyValue(property) !== expected.getPropertyValue(property));
          if (getComputedStyle(widget.querySelector('.zen')!).color !== getComputedStyle(accent).color) mismatches.push('accent text');
          if (getComputedStyle(widget.querySelector('.xp-track > span')!).backgroundColor !== getComputedStyle(accent).backgroundColor) mismatches.push('accent progress');
          if (mismatches.length) failures.push({ theme, density, glass, properties: mismatches });
        }
      } finally {
        for (const [key, value] of original) { if (value === null) root.removeAttribute(key); else root.setAttribute(key, value); }
        reference.remove();
        motion.remove();
      }
      return failures;
    }, themes);
    expect(themeFailures.slice(0, 4)).toEqual([]);
    expect(themeFailures).toHaveLength(0);
    const quests = card.locator('summary');
    await quests.focus();
    await page.keyboard.press('Enter');
    expect(await card.getByRole('img', { name: 'Seed star earned' }).isVisible()).toBe(true);
    expect(await card.getByText('No active quests', { exact: true }).count()).toBe(3);
    expect(await card.getByText('+2.50%', { exact: true }).isVisible()).toBe(true);
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.route('**/api/integrations/999991/c411-avatar*', route => route.fulfill({ status: 404 }));
    await page.reload();
    await card.getByRole('img', { name: "C411 member's avatar unavailable" }).waitFor();
    payload = { ...payload, class: null, avatarUrl: null, xpIntoLevel: 0, xpToNextLevel: 0, downloadAllowed: false, blockedReason: 'insufficient_balance' };
    await page.reload();
    await card.getByText('No class chosen', { exact: true }).waitFor();
    expect(await card.locator('details').count()).toBe(0);
    expect(await card.getByText('No next-level target', { exact: true }).isVisible()).toBe(true);
    expect(await card.getByText('Insufficient balance', { exact: true }).isVisible()).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(pageErrors).toEqual([]);
  } finally {
    await page.close();
  }
}, 30_000);

e2e('a very long unbroken integration name wraps inside its card, widget and settings alike', async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const longName = 'Long-' + 'x'.repeat(120);
  try {
    await page.route('**/api/integrations', route => route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify([
        { id: 91, name: longName, type: 'monitor', config: {}, enabled: true, refreshSeconds: 30, position: 0 },
        { id: 92, name: longName, type: 'c411', config: {}, enabled: true, refreshSeconds: 300, position: 1 },
        { id: 93, name: longName, type: 'qbittorrent', config: {}, enabled: true, refreshSeconds: 30, position: 2 },
      ]),
    }));
    await page.route('**/api/integrations/types', route => route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify([
        { type: 'monitor', label: 'Monitor', defaultRefreshSeconds: 30, fields: [] },
        { type: 'c411', label: 'C411', defaultRefreshSeconds: 300, fields: [] },
        { type: 'qbittorrent', label: 'qBittorrent', defaultRefreshSeconds: 30, fields: [] },
      ]),
    }));
    await page.route('**/api/integrations/91/data', route => route.fulfill({
      contentType: 'application/json', body: JSON.stringify({ sites: [] }),
    }));
    await page.route('**/api/integrations/92/data', route => route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        username: 'member', avatarUrl: null, level: 1, xpIntoLevel: 0, xpToNextLevel: 0,
        updatedAt: Date.now(), zen: 0, uploaded: 0, downloaded: 0, ratio: 0,
        downloadAllowed: true, blockedReason: null, freeleech: false, freeleechSources: [], team: null, class: null,
      }),
    }));
    await page.route('**/api/integrations/93/data', route => route.fulfill({
      contentType: 'application/json', body: JSON.stringify({ torrents: [], aggregateDlSpeed: 0, aggregateUpSpeed: 0 }),
    }));
    const noHScroll = () => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
    await page.goto(BASE, { waitUntil: 'load' });
    await page.getByText(longName, { exact: true }).first().waitFor({ state: 'visible' });
    expect(await noHScroll()).toBe(true);
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await noHScroll()).toBe(true);

    // the torrent list modal takes the same name as its title: the panel,
    // its meta line and the close button must stay inside the viewport
    const torrentCard = page.locator('.summary-card-open');
    const modal = page.locator('dialog.modal-panel');
    for (const width of [390, 1280]) {
      await page.setViewportSize({ width, height: 844 });
      await torrentCard.click();
      await modal.waitFor({ state: 'visible' });
      const close = modal.getByRole('button', { name: 'Close' });
      expect(await close.isVisible()).toBe(true);
      // The panel is overflow:hidden at a viewport-capped width, so page
      // scrollWidth cannot see a title spilling inside it (it clips at
      // x<0 instead): assert panel/title/meta/close geometry directly.
      const outOfViewport = await page.evaluate(() => {
        const bad = (sel: string) => {
          const el = document.querySelector(sel);
          if (!el) return `${sel} missing`;
          const r = el.getBoundingClientRect();
          return r.left >= 0 && r.right <= innerWidth ? null : `${sel} at ${r.left}..${r.right}`;
        };
        return ['.modal-panel', '.modal-head .mt', '.modal-head .mm', '.modal-head .iconbtn']
          .map(bad).filter(Boolean);
      });
      expect(outOfViewport).toEqual([]);
      expect(await noHScroll()).toBe(true);
      await close.click();
      await modal.waitFor({ state: 'hidden' });
    }
    await page.setViewportSize({ width: 390, height: 844 });

    await page.goto(`${BASE}/#settings`, { waitUntil: 'load' });
    await page.locator('.svc-title h3', { hasText: longName }).first().waitFor({ state: 'visible' });
    expect(await noHScroll()).toBe(true);
    // the long-named card's own buttons stay on the card, reachable
    const edit = page.locator('.svc-card', { hasText: longName }).getByRole('button', { name: 'Edit' }).first();
    expect(await edit.isVisible()).toBe(true);
    await page.setViewportSize({ width: 1280, height: 900 });
    expect(await noHScroll()).toBe(true);
  } finally {
    await page.close();
  }
}, 30_000);

e2e('an unreachable service degrades to a down state, not a crash', async () => {
  const page = await browser.newPage();
  await page.goto(BASE, { waitUntil: 'load' });
  // the e2e setup points monitor integration 1 at 127.0.0.1:1; it must surface as down.
  // (skipped against a live URL whose config we don't control)
  if (!EXTERNAL) {
    await page.locator('.dot.down').first().waitFor({ state: 'visible', timeout: 15_000 });
  }
  await page.close();
}, 30_000);

e2e('integration data endpoints stay 200 and serve a stable payload on repeat hits', async () => {
  if (!hnIntegrationId) return;
  const url = `${BASE}/api/integrations/${hnIntegrationId}/data`;
  const first = await fetch(url);
  expect(first.status).toBe(200);
  const a = await first.text();

  const second = await fetch(url);
  expect(second.status).toBe(200);
  const b = await second.text();

  expect(b).toBe(a);
}, 30_000);

e2e('backup export stays in the server filesystem', async () => {
  const page = await browser.newPage();
  let method = '';
  let body: unknown = null;
  await page.route('**/api/backup', async (route) => {
    method = route.request().method();
    if (method === 'POST') {
      body = route.request().postDataJSON();
      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({ path: 'config/backups/labby-backup-test.json' }),
      });
    } else {
      await route.fulfill({ status: 405 });
    }
  });

  await page.goto(`${BASE}/#settings`, { waitUntil: 'load' });
  await page.getByRole('button', { name: 'Export backup' }).click();
  await page.waitForTimeout(100);
  expect(method).toBe('POST');
  expect(body).toEqual({ method: 'instance-key' });
  await page.getByText('Saved to config/backups/labby-backup-test.json').waitFor({ state: 'visible', timeout: 5_000 });
  expect(page.url()).toBe(`${BASE}/#settings`);
  await page.close();
}, 30_000);

e2e('passphrase backup sends the method and passphrase, and restore prompts for it', async () => {
  const page = await browser.newPage();
  let backupBody: unknown = null;
  let restoreBody: unknown = null;
  await page.route('**/api/backup', async (route) => {
    backupBody = route.request().postDataJSON();
    await route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({ path: 'config/backups/labby-backup-test.json' }),
    });
  });
  await page.route('**/api/restore', async (route) => {
    restoreBody = route.request().postDataJSON();
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true }) });
  });

  try {
    await page.goto(`${BASE}/#settings`, { waitUntil: 'load' });
    await page.locator('input[name="backup-method"][value="passphrase"]').check();
    await page.locator('#backup-passphrase').fill('visible-check');
    await page.getByRole('button', { name: 'Show backup passphrase' }).click();
    expect(await page.locator('#backup-passphrase').getAttribute('type')).toBe('text');
    await page.locator('input[name="backup-method"][value="instance-key"]').check();
    await page.locator('input[name="backup-method"][value="passphrase"]').check();
    expect(await page.locator('#backup-passphrase').getAttribute('type')).toBe('password');
    await page.locator('#backup-passphrase').fill('correct horse battery staple');
    await page.getByRole('button', { name: 'Export backup' }).click();
    await page.getByText('Saved to config/backups/labby-backup-test.json').waitFor({ state: 'visible', timeout: 5_000 });
    expect(backupBody).toEqual({
      method: 'passphrase',
      passphrase: 'correct horse battery staple',
    });

    const encrypted = {
      version: 2,
      exportedAt: '2026-01-01T00:00:00.000Z',
      encryption: {
        method: 'passphrase',
        kdf: { name: 'scrypt', N: 16384, r: 8, p: 1 },
        salt: 'AAAAAAAAAAAAAAAAAAAAAA',
        keyCheck: 'enc:v1:test',
      },
      dashboard: {
        title: 'Labby',
        theme: { default: 'system', layout: 'masonry', density: 'compact', motion: false, glass: true },
      },
      integrations: [],
    };
    page.once('dialog', (dialog) => dialog.accept());
    await page.locator('input[type="file"]').setInputFiles({
      name: 'encrypted-backup.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(encrypted)),
    });
    await page.locator('dialog[open]').getByText('Restore encrypted backup').waitFor({ state: 'visible', timeout: 5_000 });
    await page.locator('#restore-passphrase').fill('the backup passphrase');
    await page.getByRole('button', { name: 'Restore backup' }).click();
    await page.waitForTimeout(200);
    expect(restoreBody).toEqual({
      backup: encrypted,
      passphrase: 'the backup passphrase',
    });
  } finally {
    await page.close();
  }
}, 30_000);

e2e('a wrong backup passphrase shows an inline error and keeps the prompt open', async () => {
  const page = await browser.newPage();
  await page.route('**/api/restore', (route) =>
    route.fulfill({
      status: 400,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'Incorrect passphrase — the backup was not restored.', code: 'invalid_passphrase' }),
    }),
  );
  try {
    await page.goto(`${BASE}/#settings`, { waitUntil: 'load' });
    const encrypted = {
      version: 2,
      encryption: { method: 'passphrase', kdf: { name: 'scrypt', N: 16384, r: 8, p: 1 }, salt: 'AAAAAAAAAAAAAAAAAAAAAA', keyCheck: 'enc:v1:test' },
      dashboard: null,
      integrations: [],
    };
    page.once('dialog', (dialog) => dialog.accept());
    await page.locator('input[type="file"]').setInputFiles({
      name: 'encrypted-backup.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(encrypted)),
    });
    await page.locator('#restore-passphrase').fill('wrong');
    await page.getByRole('button', { name: 'Restore backup' }).click();
    await page.getByRole('alert').filter({ hasText: 'Incorrect passphrase' }).waitFor({ state: 'visible', timeout: 5_000 });
    expect(await page.locator('#restore-passphrase').isVisible()).toBe(true);
  } finally {
    await page.close();
  }
}, 30_000);

e2e('Customize dialog traps focus, closes on Escape, and returns focus to its trigger', async () => {
  const page = await browser.newPage();
  await page.goto(BASE, { waitUntil: 'load' });
  await page.locator('.card').first().waitFor({ state: 'visible', timeout: 10_000 });

  const trigger = page.getByRole('button', { name: 'Customize interface' });
  await trigger.click();

  const dialog = page.locator('dialog[open]');
  await dialog.waitFor({ state: 'visible', timeout: 5_000 });

  for (let i = 0; i < 10; i++) await page.keyboard.press('Tab');
  expect(await page.evaluate(() => !!document.activeElement?.closest('dialog'))).toBe(true);

  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached', timeout: 5_000 });
  expect(await page.evaluate(() => document.activeElement?.getAttribute('aria-label'))).toBe(
    'Customize interface',
  );

  await page.close();
}, 30_000);

e2e('Integration dialog traps focus, closes on backdrop click, and returns focus to its trigger', async () => {
  const page = await browser.newPage();
  await page.goto(`${BASE}/#settings`, { waitUntil: 'load' });
  await page.locator('.svc-card').first().waitFor({ state: 'visible', timeout: 10_000 });

  const trigger = page.locator('.type-pick').first();
  const triggerLabel = await trigger.textContent();
  await trigger.click();

  const dialog = page.locator('dialog[open]');
  await dialog.waitFor({ state: 'visible', timeout: 5_000 });

  for (let i = 0; i < 10; i++) await page.keyboard.press('Tab');
  expect(await page.evaluate(() => !!document.activeElement?.closest('dialog'))).toBe(true);

  await page.mouse.click(2, 2); // far corner, outside the dialog panel
  await dialog.waitFor({ state: 'detached', timeout: 5_000 });
  expect(await page.evaluate(() => document.activeElement?.textContent?.trim())).toBe(
    triggerLabel?.trim(),
  );

  await page.close();
}, 30_000);

e2e('Service reordering is keyboard-reachable on a desktop (fine pointer) viewport', async () => {
  const page = await browser.newPage();
  await page.goto(`${BASE}/#settings`, { waitUntil: 'load' });
  await page.locator('.svc-card').first().waitFor({ state: 'visible', timeout: 10_000 });

  const moveDown = page.locator('.svc-card').first().locator('button[aria-label="Move down"]');
  expect(await moveDown.isVisible()).toBe(true);

  const namesBefore = await page.locator('.svc-title h3').allTextContents();
  await moveDown.focus();
  await page.keyboard.press('Enter');
  await page.waitForTimeout(200);
  const namesAfter = await page.locator('.svc-title h3').allTextContents();

  expect(namesAfter[0]).toBe(namesBefore[1]);
  expect(namesAfter[1]).toBe(namesBefore[0]);

  await page.close();
}, 30_000);

/** Wait until no card is sliding, so measured positions are final. */
const slotsAtRest = (page: Page) =>
  page.waitForFunction(
    () => !document.getAnimations().some((a) => a.id === 'slot-flip') && !document.querySelector('.drag-ghost'),
  );

const boardOrder = (page: Page) =>
  page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>('.grid > .widget-slot')].map((el) => Number(el.dataset.widgetId)),
  );

/** A board of `count` stubbed monitors (ids from 91) that records every order request. */
async function arrangeBoard(
  options: { width: number; height: number; count?: number; touch?: boolean; compact?: boolean },
  respond: (path: string) => Promise<number> = async () => 200,
) {
  const context = await browser.newContext({
    viewport: { width: options.width, height: options.height },
    hasTouch: options.touch ?? false,
  });
  const page = await context.newPage();
  const rows = Array.from({ length: options.count ?? 3 }, (_, i) => ({
    id: 91 + i,
    name: `Card ${91 + i}`,
    type: 'monitor',
    config: {},
    enabled: true,
    refreshSeconds: 30,
    position: i,
    mobilePosition: null,
  }));
  const posts: Array<{ path: string; ids: number[] }> = [];
  await page.route(/\/api\/integrations\/(reorder|mobile-reorder|mobile-reset)$/, async (route) => {
    const path = route.request().url().split('/').at(-1) as string;
    posts.push({ path, ids: (route.request().postDataJSON() as { ids: number[] }).ids });
    const status = await respond(path);
    await route.fulfill({ status, contentType: 'application/json', body: '{}' });
  });
  await page.route('**/api/integrations', (route) =>
    route.fulfill({ contentType: 'application/json', body: JSON.stringify(rows) }),
  );
  await page.route(/\/api\/integrations\/9\d\/data$/, (route) =>
    route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        sites: [{ title: 'Site', checkUrl: 'http://127.0.0.1:1', status: 'down', latencyMs: null }],
        summary: { up: 0, warn: 0, down: 1 },
      }),
    }),
  );
  if (options.compact) await page.addInitScript(() => localStorage.setItem('labby-density', 'compact'));
  await page.goto(BASE, { waitUntil: 'load' });
  // Loaded content, not skeletons: tests below compare card sizes.
  await page.waitForFunction(
    (n) => document.querySelectorAll('.widget-slot .row').length === n,
    rows.length,
  );
  return { page, posts, close: () => context.close() };
}

const startArranging = async (page: Page) => {
  await page.getByRole('button', { name: 'Arrange widgets' }).click();
  await page.locator('.arrange-bar').waitFor({ state: 'visible' });
  await slotsAtRest(page);
};

const until = async (condition: () => boolean | Promise<boolean>) => {
  for (let i = 0; i < 80 && !(await condition()); i++) await Bun.sleep(50);
};

e2e('the phone header is one row at every width, even with a long title and large counts', async () => {
  for (const compact of [false, true]) {
    const { page, close } = await arrangeBoard({ width: 390, height: 844, compact });
    try {
      for (const long of [false, true]) {
        if (long) {
          await page.evaluate(() => {
            (document.querySelector('.brand span') as HTMLElement).textContent = 'a very long dashboard title';
            for (const b of document.querySelectorAll('.summary b')) b.textContent = '28';
          });
        }
        for (const width of [320, 360, 390, 430, 720]) {
          await page.setViewportSize({ width, height: 844 });
          const header = await page.evaluate(() => {
            const items = [...document.querySelectorAll('.top-in > *')]
              .filter((el) => !el.classList.contains('sr-only'))
              .map((el) => el.getBoundingClientRect())
              .filter((r) => r.width > 0);
            return {
              height: document.querySelector('header.top')?.getBoundingClientRect().height ?? 0,
              right: Math.max(...items.map((r) => r.right)),
              overlaps: items.some((r, i) => i > 0 && r.left < items[i - 1].right),
            };
          });
          expect(header.height).toBeLessThan(64);
          expect(header.right).toBeLessThanOrEqual(width);
          expect(header.overlaps).toBe(false);
        }
      }
      await page.setViewportSize({ width: 320, height: 844 });
      if (process.env.HEADER_SHOT) await page.screenshot({ path: `/tmp/hdr-${compact}.png`, clip: { x: 0, y: 0, width: 320, height: 130 } });
    } finally {
      await close();
    }
  }
}, 30_000);

e2e('arrange: quick moves on a slow connection all land, and focus stays on the pressed button', async () => {
  const { page, posts, close } = await arrangeBoard({ width: 1280, height: 900, count: 5 }, async () => {
    await Bun.sleep(300);
    return 200;
  });
  try {
    await startArranging(page);
    const down = page.getByRole('button', { name: 'Move Card 91 down' });
    await down.focus();
    for (let i = 0; i < 3; i++) await page.keyboard.press('Enter');
    expect(await boardOrder(page)).toEqual([92, 93, 94, 91, 95]);
    expect(await down.evaluate((el) => el === document.activeElement)).toBe(true);
    await until(() => posts.at(-1)?.ids.join() === '92,93,94,91,95');
    expect(posts.at(-1)?.ids).toEqual([92, 93, 94, 91, 95]);
  } finally {
    await close();
  }
}, 30_000);

e2e('arrange: a save that fails after Done puts the board back and says so', async () => {
  const { page, close } = await arrangeBoard({ width: 1280, height: 900 }, async () => {
    await Bun.sleep(300);
    return 500;
  });
  try {
    await startArranging(page);
    await page.getByRole('button', { name: 'Move Card 91 down' }).click();
    expect(await boardOrder(page)).toEqual([92, 91, 93]);
    await page.getByRole('button', { name: 'Done', exact: true }).click();
    await page.locator('.arrange-error').waitFor({ state: 'visible' });
    expect(await boardOrder(page)).toEqual([91, 92, 93]);
  } finally {
    await close();
  }
}, 30_000);

e2e('arrange: Undo and Cancel on a phone return it to following the desktop order', async () => {
  const { page, posts, close } = await arrangeBoard({ width: 390, height: 844, compact: true });
  try {
    // The arrange button must not push the phone header onto another row.
    expect((await page.locator('header.top').boundingBox())!.height).toBeLessThan(64);
    await startArranging(page);
    for (const exit of ['Undo', 'Cancel']) {
      await page.getByRole('button', { name: 'Move Card 91 down' }).click();
      await until(() => posts.at(-1)?.path === 'mobile-reorder');
      await page.getByRole('button', { name: exit, exact: true }).click();
      await until(() => posts.at(-1)?.path === 'mobile-reset');
      expect(posts.at(-1)?.path).toBe('mobile-reset');
      expect(await boardOrder(page)).toEqual([91, 92, 93]);
    }
  } finally {
    await close();
  }
}, 30_000);

e2e('arrange: a picked-up card keeps focus and stays in view, and tabbing away puts it back', async () => {
  const { page, posts, close } = await arrangeBoard({ width: 390, height: 600, count: 9 });
  try {
    await startArranging(page);
    const grip = page.locator('[data-arrange-handle="91"]');
    await grip.focus();
    await page.keyboard.press('Space');
    for (let i = 0; i < 6; i++) await page.keyboard.press('ArrowDown');
    expect(await grip.evaluate((el) => el === document.activeElement)).toBe(true);
    const inView = () =>
      grip.evaluate((el) => {
        const r = el.getBoundingClientRect();
        const header = document.querySelector('header.top') as HTMLElement;
        return r.top >= header.getBoundingClientRect().bottom && r.bottom <= window.innerHeight;
      });
    await until(inView);
    expect(await inView()).toBe(true);
    for (let i = 0; i < 5; i++) await page.keyboard.press('ArrowUp');
    await until(inView);
    expect(await inView()).toBe(true);
    await page.keyboard.press('Tab');
    await until(async () => (await boardOrder(page))[0] === 91);
    expect((await boardOrder(page))[0]).toBe(91);
    expect(posts).toEqual([]);
  } finally {
    await close();
  }
}, 30_000);

e2e('arrange: touch drag autoscrolls while held still at the edge, and a second finger is ignored', async () => {
  const { page, posts, close } = await arrangeBoard({ width: 390, height: 600, count: 9, touch: true });
  try {
    await startArranging(page);
    const cdp = await page.context().newCDPSession(page);
    const box = await page.locator('[data-arrange-handle="91"]').boundingBox();
    const start = { x: box!.x + 22, y: box!.y + 22, id: 1 };
    const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', touchPoints: Array<{ x: number; y: number; id: number }>) =>
      cdp.send('Input.dispatchTouchEvent', { type, touchPoints });
    await touch('touchStart', [start]);
    for (let y = start.y; y < 560; y += 40) await touch('touchMove', [{ ...start, y }]);
    const held = { ...start, y: 580 };
    await touch('touchMove', [held]);
    const bottomed = () =>
      page.evaluate(() => window.scrollY > 100 && window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 2);
    await until(bottomed);
    expect(await bottomed()).toBe(true);
    await touch('touchStart', [held, { x: 200, y: 200, id: 2 }]);
    await touch('touchEnd', [held]);
    expect(await page.locator('.drag-ghost').count()).toBe(1);
    await touch('touchMove', [{ ...held, y: 560 }]);
    await touch('touchEnd', []);
    await slotsAtRest(page);
    await until(() => posts.length > 0);
    expect(posts.length).toBe(1);
    expect(posts[0].ids.indexOf(91)).toBeGreaterThan(5);
    expect(await boardOrder(page)).toEqual(posts[0].ids);
  } finally {
    await close();
  }
}, 30_000);

e2e('arrange: entering the mode keeps card heights, the ghost matches its card, compact spacing holds', async () => {
  const { page, close } = await arrangeBoard({ width: 1280, height: 900, compact: true });
  try {
    const heights = () =>
      page.locator('.grid .card').evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().height)));
    const normal = await heights();
    expect(await page.locator('.widget-slot').first().evaluate((el) => getComputedStyle(el).marginBottom)).toBe('12px');
    await startArranging(page);
    expect(await heights()).toEqual(normal);
    const box = await page.locator('[data-arrange-handle="92"]').boundingBox();
    await page.mouse.move(box!.x + 22, box!.y + 22);
    await page.mouse.down();
    await page.mouse.move(box!.x + 40, box!.y + 30, { steps: 4 });
    await page.locator('.drag-ghost').waitFor();
    // The ghost sits under the pointer, wherever the card was grabbed.
    const ghostGrip = await page.locator('.drag-ghost [data-control="grip"]').boundingBox();
    expect(Math.abs(ghostGrip!.x + ghostGrip!.width / 2 - (box!.x + 40))).toBeLessThan(4);
    expect(Math.abs(ghostGrip!.y + ghostGrip!.height / 2 - (box!.y + 30))).toBeLessThan(4);
    // Unscaled size: the ghost is the whole card, controls included.
    expect(await page.locator('.drag-ghost').evaluate((el) => el.offsetHeight)).toBe(normal[1]);
    expect(await page.locator('.drag-ghost [data-control="grip"]').count()).toBe(1);
    await page.keyboard.press('Escape');
    await slotsAtRest(page);
    expect(await boardOrder(page)).toEqual([91, 92, 93]);
    await page.mouse.up();
    // Escape only put the card back; the mode is still on.
    expect(await page.locator('.arrange-bar').count()).toBe(1);
  } finally {
    await close();
  }
}, 30_000);

e2e('dashboard arrange mode reorders by button, keyboard pick-up, and pointer drag', async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const rows = [
    { id: 91, name: 'Alpha', type: 'monitor', config: {}, enabled: true, refreshSeconds: 30, position: 0, mobilePosition: null },
    { id: 92, name: 'Beta', type: 'monitor', config: {}, enabled: true, refreshSeconds: 30, position: 1, mobilePosition: null },
    { id: 93, name: 'Gamma', type: 'monitor', config: {}, enabled: true, refreshSeconds: 30, position: 2, mobilePosition: null },
  ];
  const reorderPosts: Array<{ ids: number[] }> = [];
  await page.route('**/api/integrations/reorder', async (route) => {
    reorderPosts.push(route.request().postDataJSON() as { ids: number[] });
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true }) });
  });
  await page.route('**/api/integrations', (route) =>
    route.fulfill({ contentType: 'application/json', body: JSON.stringify(rows) }),
  );
  for (const row of rows) {
    await page.route(`**/api/integrations/${row.id}/data`, (route) =>
      route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          sites: [{ title: row.name, checkUrl: 'http://127.0.0.1:1', status: 'down', latencyMs: null }],
          summary: { up: 0, warn: 0, down: 1 },
        }),
      }),
    );
  }
  const slotOrder = () =>
    page.evaluate(() => [...document.querySelectorAll('.widget-slot')].map((el) => (el as HTMLElement).dataset.widgetId));
  const liveText = () => page.locator('[aria-live="polite"]').first().innerText();
  try {
    await page.goto(BASE, { waitUntil: 'load' });
    await page.locator('.widget-slot').first().waitFor({ state: 'visible', timeout: 10_000 });
    expect(await slotOrder()).toEqual(['91', '92', '93']);

    await page.getByRole('button', { name: 'Arrange widgets' }).click();
    await page.locator('.arrange-bar').waitFor({ state: 'visible' });
    expect(await page.getByRole('button', { name: 'Arrange widgets' }).getAttribute('aria-pressed')).toBe('true');

    // Button move (the non-drag alternative) saves immediately.
    await page.getByRole('button', { name: 'Move Alpha down' }).click();
    await page.waitForFunction(
      () => [...document.querySelectorAll('.widget-slot')].map((el) => (el as HTMLElement).dataset.widgetId).join() === '92,91,93',
    );
    await until(() => reorderPosts.at(-1)?.ids.join() === '92,91,93');
    expect(reorderPosts.at(-1)?.ids).toEqual([92, 91, 93]);
    expect(await liveText()).toContain('Alpha moved to position 2 of 3');

    // Keyboard: Space picks up, arrows move, Space drops and saves.
    const gammaHandle = page.locator('[data-arrange-handle="93"]');
    await gammaHandle.focus();
    await page.keyboard.press('Space');
    expect(await liveText()).toContain('Gamma picked up');
    await page.keyboard.press('ArrowUp');
    expect(await slotOrder()).toEqual(['92', '93', '91']);
    await page.keyboard.press('Space');
    for (let i = 0; i < 40 && reorderPosts.at(-1)?.ids.join() !== '92,93,91'; i++) await page.waitForTimeout(50);
    expect(reorderPosts.at(-1)?.ids).toEqual([92, 93, 91]);
    expect(await liveText()).toContain('Gamma moved to position 2 of 3');

    // Escape cancels a pick-up without saving.
    const postsBeforeCancel = reorderPosts.length;
    await page.locator('[data-arrange-handle="92"]').focus();
    await page.keyboard.press('Space');
    await page.keyboard.press('ArrowDown');
    expect(await slotOrder()).toEqual(['93', '92', '91']);
    await page.keyboard.press('Escape');
    expect(await slotOrder()).toEqual(['92', '93', '91']);
    expect(reorderPosts.length).toBe(postsBeforeCancel);
    expect(await liveText()).toContain('Beta move cancelled');

    // Pointer drag from the grip: ghost follows, drop saves.
    await slotsAtRest(page);
    const handleBox = await page.locator('[data-arrange-handle="91"]').boundingBox();
    const firstSlotBox = await page.locator('.widget-slot[data-widget-id="92"]').boundingBox();
    expect(handleBox).not.toBeNull();
    expect(firstSlotBox).not.toBeNull();
    await page.mouse.move(handleBox!.x + handleBox!.width / 2, handleBox!.y + handleBox!.height / 2);
    await page.mouse.down();
    await page.mouse.move(firstSlotBox!.x + firstSlotBox!.width / 2, firstSlotBox!.y + 12, { steps: 12 });
    expect(await page.locator('.drag-ghost').count()).toBe(1);
    await page.mouse.up();
    await page.waitForFunction(
      () => [...document.querySelectorAll('.widget-slot')].map((el) => (el as HTMLElement).dataset.widgetId).join() === '91,92,93',
    );
    // The drop saves asynchronously; the live preview already changed the DOM.
    for (let i = 0; i < 40 && reorderPosts.at(-1)?.ids.join() !== '91,92,93'; i++) await page.waitForTimeout(50);
    expect(reorderPosts.at(-1)?.ids).toEqual([91, 92, 93]);

    await page.getByRole('button', { name: 'Done', exact: true }).click();
    await page.locator('.arrange-bar').waitFor({ state: 'detached' });
    expect(await page.getByRole('button', { name: 'Arrange widgets' }).getAttribute('aria-pressed')).toBe('false');
  } finally {
    await page.close();
  }
}, 30_000);

e2e('mobile order editor at phone width reorders independently and resets to desktop', async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const rows = [
    { id: 91, name: 'Alpha', type: 'monitor', config: {}, enabled: true, refreshSeconds: 30, position: 0, mobilePosition: null },
    { id: 92, name: 'Beta', type: 'monitor', config: {}, enabled: true, refreshSeconds: 30, position: 1, mobilePosition: null },
    { id: 93, name: 'Gamma', type: 'monitor', config: {}, enabled: true, refreshSeconds: 30, position: 2, mobilePosition: null },
  ];
  const mobilePosts: Array<{ ids: number[] }> = [];
  let resetPosts = 0;
  await page.route('**/api/integrations/mobile-reorder', async (route) => {
    mobilePosts.push(route.request().postDataJSON() as { ids: number[] });
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true }) });
  });
  await page.route('**/api/integrations/mobile-reset', async (route) => {
    resetPosts++;
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true }) });
  });
  await page.route('**/api/integrations/types', (route) =>
    route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify([{ type: 'monitor', label: 'Monitor', defaultRefreshSeconds: 30, fields: [] }]),
    }),
  );
  await page.route('**/api/integrations', (route) =>
    route.fulfill({ contentType: 'application/json', body: JSON.stringify(rows) }),
  );
  const mobileNames = () => page.locator('.mobile-row .mobile-names strong').allTextContents();
  try {
    await page.goto(`${BASE}/#settings`, { waitUntil: 'load' });
    await page.locator('.mobile-row').first().waitFor({ state: 'visible', timeout: 10_000 });
    await page.locator('.mobile-order').scrollIntoViewIfNeeded();
    expect(await mobileNames()).toEqual(['Alpha', 'Beta', 'Gamma']);
    expect(await page.locator('.mobile-status').innerText()).toContain('No custom mobile order yet');
    expect(await page.getByRole('button', { name: 'Use desktop order' }).isDisabled()).toBe(true);

    await page.getByRole('button', { name: 'Move Beta up in mobile order' }).click();
    await page.waitForFunction(
      () => [...document.querySelectorAll('.mobile-row .mobile-names strong')].map((el) => el.textContent).join() === 'Beta,Alpha,Gamma',
    );
    await until(() => mobilePosts.at(-1)?.ids.join() === '92,91,93');
    expect(mobilePosts.at(-1)?.ids).toEqual([92, 91, 93]);
    expect(await page.locator('[aria-live="polite"]').first().innerText()).toContain(
      'Beta moved to position 1 of 3 in the mobile order',
    );

    // Move-to-position select jumps straight to a rank.
    await page.locator('#mobile-pos-93').selectOption('1');
    await page.waitForFunction(
      () => [...document.querySelectorAll('.mobile-row .mobile-names strong')].map((el) => el.textContent).join() === 'Gamma,Beta,Alpha',
    );
    await until(() => mobilePosts.at(-1)?.ids.join() === '93,92,91');
    expect(mobilePosts.at(-1)?.ids).toEqual([93, 92, 91]);

    await page.getByRole('button', { name: 'Use desktop order' }).click();
    await page.waitForFunction(
      () => [...document.querySelectorAll('.mobile-row .mobile-names strong')].map((el) => el.textContent).join() === 'Alpha,Beta,Gamma',
    );
    for (let i = 0; i < 40 && resetPosts === 0; i++) await page.waitForTimeout(50);
    expect(resetPosts).toBe(1);
    expect(await page.locator('.mobile-status').innerText()).toContain('No custom mobile order yet');

    // While phones follow the desktop, reordering the desktop list moves this one too.
    await page.route('**/api/integrations/reorder', (route) => route.fulfill({ contentType: 'application/json', body: '{}' }));
    await page.locator('.svc-card .row-actions').first().getByRole('button', { name: 'Move down' }).click();
    expect(await mobileNames()).toEqual(['Beta', 'Alpha', 'Gamma']);
  } finally {
    await page.close();
  }
}, 30_000);

e2eLocalOnly('desktop arrange persists after reload and mobile order applies only on phones', async () => {
  const rowsBefore = (await (await fetch(`${BASE}/api/integrations`)).json()) as Array<{
    id: number;
    name: string;
    enabled: boolean;
  }>;
  const originalDesktopIds = rowsBefore.map((r) => r.id);
  const enabledByDesktop = rowsBefore.filter((r) => r.enabled).map((r) => r.id);
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const slotOrder = () =>
    page.evaluate(() => [...document.querySelectorAll('.widget-slot')].map((el) => (el as HTMLElement).dataset.widgetId));
  try {
    await page.goto(BASE, { waitUntil: 'load' });
    await page.locator('.widget-slot').first().waitFor({ state: 'visible', timeout: 10_000 });
    expect(await slotOrder()).toEqual(enabledByDesktop.map(String));

    await page.getByRole('button', { name: 'Arrange widgets' }).click();
    const first = page.locator('.widget-slot').first();
    const firstName = rowsBefore.find((r) => r.id === enabledByDesktop[0])?.name ?? '';
    await first.getByRole('button', { name: `Move ${firstName} down` }).click();
    await page.waitForFunction(
      (expected) =>
        [...document.querySelectorAll('.widget-slot')].map((el) => (el as HTMLElement).dataset.widgetId).join() !== expected,
      enabledByDesktop.map(String).join(','),
    );
    const desktopAfterMove = (await slotOrder()).map(Number);
    const expectedDesktop = [enabledByDesktop[1], enabledByDesktop[0], ...enabledByDesktop.slice(2)];
    expect(desktopAfterMove).toEqual(expectedDesktop);
    await page.getByRole('button', { name: 'Done', exact: true }).click();

    await page.reload({ waitUntil: 'load' });
    await page.locator('.widget-slot').first().waitFor({ state: 'visible', timeout: 10_000 });
    expect(await slotOrder()).toEqual(expectedDesktop.map(String));

    // A reversed mobile order shows on a phone viewport and nowhere else.
    const reversed = [...originalDesktopIds].reverse();
    await fetch(`${BASE}/api/integrations/mobile-reorder`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: reversed }),
    });
    const expectedMobile = reversed.filter((id) => enabledByDesktop.includes(id));
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload({ waitUntil: 'load' });
    await page.locator('.widget-slot').first().waitFor({ state: 'visible', timeout: 10_000 });
    await page.waitForFunction(
      (expected) =>
        [...document.querySelectorAll('.widget-slot')].map((el) => (el as HTMLElement).dataset.widgetId).join() === expected,
      expectedMobile.map(String).join(','),
    );
    expect(await slotOrder()).toEqual(expectedMobile.map(String));
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.waitForFunction(
      (expected) =>
        [...document.querySelectorAll('.widget-slot')].map((el) => (el as HTMLElement).dataset.widgetId).join() === expected,
      expectedDesktop.map(String).join(','),
    );
    expect(await slotOrder()).toEqual(expectedDesktop.map(String));
  } finally {
    await page.close().catch(() => {});
    await fetch(`${BASE}/api/integrations/reorder`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: originalDesktopIds }),
    }).catch(() => {});
    await fetch(`${BASE}/api/integrations/mobile-reset`, { method: 'POST' }).catch(() => {});
  }
}, 30_000);

e2eLocalOnly('Docker widget counts only running containers as "Running"', async () => {
  const createRes = await fetch(`${BASE}/api/integrations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Docker E2E',
      type: 'docker',
      enabled: true,
      refreshSeconds: 300,
      config: { show: 'all' },
    }),
  });
  const { id } = (await createRes.json()) as { id: number };

  const page = await browser.newPage();
  try {
    const containers = [
      { id: 'a', name: 'up-1', image: 'x', state: 'running', status: 'Up', cpuPercent: 1 },
      { id: 'b', name: 'up-2', image: 'x', state: 'running', status: 'Up', cpuPercent: 1 },
      { id: 'c', name: 'down-1', image: 'x', state: 'exited', status: 'Exited', cpuPercent: null },
    ];
    await page.route(`**/api/integrations/${id}/data`, async (route) => {
      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({ containers }),
      });
    });

    await page.goto(BASE, { waitUntil: 'load' });
    const card = page.getByRole('button', { name: /Docker E2E/ });
    await card.waitFor({ state: 'visible', timeout: 10_000 });
    const gaugeValue = await card.locator('.gauge .v').first().textContent();
    expect(gaugeValue?.trim()).toBe('2');

    await card.click();
    const dialog = page.locator('dialog[open]');
    await dialog.waitFor({ state: 'visible', timeout: 5_000 });
    const meta = await dialog.locator('.mm').textContent();
    expect(meta?.trim()).toBe('2/3 running');
  } finally {
    await page.close();
    await fetch(`${BASE}/api/integrations/${id}`, { method: 'DELETE' });
  }
}, 30_000);

e2e('Canceling the Customize dialog discards the unsaved custom CSS preview', async () => {
  const page = await browser.newPage();
  await page.goto(BASE, { waitUntil: 'load' });
  await page.locator('.card').first().waitFor({ state: 'visible', timeout: 10_000 });

  const draftCss = 'body { background: rgb(1, 2, 3) !important; }';

  await page.getByRole('button', { name: 'Customize interface' }).click();
  await page.locator('dialog[open]').waitFor({ state: 'visible', timeout: 5_000 });
  await page.locator('#settings-css').fill(draftCss);

  const liveWhileOpen = await page.evaluate(
    () => document.getElementById('labby-custom-css-dynamic')?.textContent ?? '',
  );
  expect(liveWhileOpen).toContain('rgb(1, 2, 3)');

  await page.keyboard.press('Escape');
  // The open attribute clears before the closing transition unmounts the dialog.
  // Wait for removal before reopening so we get a fresh dialog component.
  await page.locator('dialog').waitFor({ state: 'detached', timeout: 5_000 });

  const liveAfterCancel = await page.evaluate(
    () => document.getElementById('labby-custom-css-dynamic')?.textContent ?? '',
  );
  expect(liveAfterCancel).not.toContain('rgb(1, 2, 3)');

  await page.getByRole('button', { name: 'Customize interface' }).click();
  await page.locator('dialog[open]').waitFor({ state: 'visible', timeout: 5_000 });
  expect(await page.locator('#settings-css').inputValue()).not.toContain('rgb(1, 2, 3)');

  await page.close();
}, 30_000);

e2eLocalOnly('Downloads modal caps the list at the configured max and reports what is hidden', async () => {
  const createRes = await fetch(`${BASE}/api/integrations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Downloads E2E',
      type: 'qbittorrent',
      enabled: true,
      refreshSeconds: 300,
      config: { max: 2 },
    }),
  });
  const { id } = (await createRes.json()) as { id: number };

  const page = await browser.newPage();
  try {
    const torrents = Array.from({ length: 5 }, (_, i) => ({
      name: `torrent-${i}`,
      progress: 50,
      dlSpeed: 0,
      upSpeed: 0,
      state: 'downloading',
      hash: `hash-${i}`,
    }));
    await page.route(`**/api/integrations/${id}/data`, async (route) => {
      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({ torrents, aggregateDlSpeed: 0, aggregateUpSpeed: 0 }),
      });
    });

    await page.goto(BASE, { waitUntil: 'load' });
    const card = page.getByRole('button', { name: /Downloads E2E/ });
    await card.waitFor({ state: 'visible', timeout: 10_000 });
    await card.click();

    const dialog = page.locator('dialog[open]');
    await dialog.waitFor({ state: 'visible', timeout: 5_000 });

    const rows = dialog.locator('.tor');
    await rows.first().waitFor({ state: 'visible', timeout: 5_000 });
    expect(await rows.count()).toBe(2);
    await dialog
      .getByText('+3 more not shown')
      .waitFor({ state: 'visible', timeout: 5_000 });
  } finally {
    await page.close();
    await fetch(`${BASE}/api/integrations/${id}`, { method: 'DELETE' });
  }
}, 30_000);

e2e('first-paint resolver applies a stored system-<palette> preference before any JS module runs', async () => {
  const page = await browser.newPage();
  await page.goto(BASE, { waitUntil: 'load' });
  await page.evaluate(() => localStorage.setItem('labby-theme', 'system-nord'));
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.reload({ waitUntil: 'commit' });
  const dataTheme = await page.evaluate(() => document.documentElement.dataset.theme);
  expect(dataTheme).toBe('dark-nord');
  await page.close();
}, 30_000);

e2e('Customize dialog mode + palette controls compose correctly and persist', async () => {
  const page = await browser.newPage();
  await page.goto(BASE, { waitUntil: 'load' });
  await page.locator('.card').first().waitFor({ state: 'visible', timeout: 10_000 });

  await page.getByRole('button', { name: 'Customize interface' }).click();
  const dialog = page.locator('dialog[open]');
  await dialog.waitFor({ state: 'visible', timeout: 5_000 });

  // Scope the palette control to the dialog — the header pill renders its own
  // "Palette selector" combobox too, and both are visible at the same time.
  await dialog.getByRole('radio', { name: 'Dark' }).check();
  await dialog.getByLabel('Palette selector').click();
  await page.getByRole('option', { name: 'Nord' }).click();

  const dataTheme = await page.evaluate(() => document.documentElement.dataset.theme);
  expect(dataTheme).toBe('dark-nord');

  await dialog.getByRole('button', { name: 'Save' }).click();
  await page.waitForTimeout(200);

  const res = await fetch(`${BASE}/api/config`);
  const config = (await res.json()) as { theme: { default: string } };
  expect(config.theme.default).toBe('dark-nord');

  // reset to system/amber so later tests see the default state
  await fetch(`${BASE}/api/theme`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ theme: 'system' }),
  });
  await page.close();
}, 30_000);

e2e('System mode composes with the selected palette', async () => {
  const page = await browser.newPage();
  await page.goto(BASE, { waitUntil: 'load' });
  await page.locator('.card').first().waitFor({ state: 'visible', timeout: 10_000 });

  await page.getByRole('button', { name: 'Customize interface' }).click();
  const dialog = page.locator('dialog[open]');
  await dialog.waitFor({ state: 'visible', timeout: 5_000 });

  await dialog.getByRole('radio', { name: 'System' }).check();
  await dialog.getByLabel('Palette selector').click();
  await page.getByRole('option', { name: 'Forest' }).click();
  await dialog.getByRole('button', { name: 'Save' }).click();
  await page.waitForTimeout(200);

  const res = await fetch(`${BASE}/api/config`);
  const config = (await res.json()) as { theme: { default: string } };
  expect(config.theme.default).toBe('system-forest');

  await fetch(`${BASE}/api/theme`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ theme: 'system' }),
  });
  await page.close();
}, 30_000);

e2e('Canceling the Customize dialog discards an unsaved mode/palette change', async () => {
  const page = await browser.newPage();
  await page.goto(BASE, { waitUntil: 'load' });
  await page.locator('.card').first().waitFor({ state: 'visible', timeout: 10_000 });

  await page.getByRole('button', { name: 'Customize interface' }).click();
  const dialog = page.locator('dialog[open]');
  await dialog.waitFor({ state: 'visible', timeout: 5_000 });
  await dialog.getByRole('radio', { name: 'Dark' }).check();
  await dialog.getByLabel('Palette selector').click();
  await page.getByRole('option', { name: 'Ocean' }).click();

  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached', timeout: 5_000 });

  const res = await fetch(`${BASE}/api/config`);
  const config = (await res.json()) as { theme: { default: string } };
  expect(config.theme.default).toBe('system');
  await page.close();
}, 30_000);

e2e('Decorative motion is off by default and toggling it updates data-motion and persists', async () => {
  const page = await browser.newPage();
  await page.goto(BASE, { waitUntil: 'load' });
  await page.locator('.card').first().waitFor({ state: 'visible', timeout: 10_000 });

  const initialMotion = await page.evaluate(() => document.documentElement.dataset.motion);
  expect(initialMotion).not.toBe('on');

  await page.getByRole('button', { name: 'Customize interface' }).click();
  const dialog = page.locator('dialog[open]');
  await dialog.waitFor({ state: 'visible', timeout: 5_000 });
  await dialog.getByRole('checkbox', { name: 'Decorative motion' }).check();
  expect(await page.evaluate(() => document.documentElement.dataset.motion)).toBe('on');

  await dialog.getByRole('button', { name: 'Save' }).click();
  await page.waitForTimeout(200);

  const res = await fetch(`${BASE}/api/config`);
  const config = (await res.json()) as { theme: { motion: boolean } };
  expect(config.theme.motion).toBe(true);

  await fetch(`${BASE}/api/theme`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ motion: false }),
  });
  await page.close();
}, 30_000);

// --- Accessibility guards -------------------------------------------------
// These lock in the semantics a screen reader depends on. They are cheap to
// break silently (an attribute drops off in a refactor and nothing looks
// wrong), which is exactly why they are asserted here.

e2e('the dashboard exposes exactly one h1 and a live region for stream state', async () => {
  const page = await browser.newPage();
  await page.goto(BASE, { waitUntil: 'load' });
  await page.locator('.card').first().waitFor({ state: 'visible', timeout: 10_000 });

  expect(await page.locator('h1').count()).toBe(1);
  expect((await page.locator('h1').innerText()).trim().length).toBeGreaterThan(0);

  // The reconnecting logo pulse is a visual-only signal; this is its text twin.
  const streamStatus = page.locator('p.sr-only[role="status"]');
  await streamStatus.waitFor({ state: 'attached', timeout: 5_000 });
  expect(await streamStatus.innerText()).toContain('Live updates');

  // sr-only must stay out of the layout while remaining in the a11y tree.
  const box = await streamStatus.boundingBox();
  expect(box?.width).toBeLessThanOrEqual(2);

  await page.close();
}, 30_000);

e2e('every focusable control paints a focus ring', async () => {
  const page = await browser.newPage();
  await page.goto(BASE, { waitUntil: 'load' });
  await page.locator('.card').first().waitFor({ state: 'visible', timeout: 10_000 });

  const selector = 'a[href],button:not([disabled]),input,textarea,select,[tabindex]:not([tabindex="-1"])';
  const controls = await page.locator(selector).all();
  expect(controls.length).toBeGreaterThan(5);

  const unringed: string[] = [];
  for (const control of controls) {
    if (!(await control.isVisible().catch(() => false))) continue;
    await control.focus().catch(() => {});
    // Several controls use `transition: all`, so the ring animates in — read
    // the settled value, not the frame the focus event landed on.
    await page.waitForTimeout(250);
    const info = await control.evaluate((node) => {
      const style = getComputedStyle(node);
      return {
        ringless: style.outlineStyle === 'none' || style.outlineWidth === '0px',
        label: node.getAttribute('aria-label') || node.textContent?.trim().slice(0, 30) || node.tagName,
      };
    });
    if (info.ringless) unringed.push(info.label);
  }
  expect(unringed).toEqual([]);
}, 60_000);

e2eLocalOnly('a download bar with no printed percentage exposes progressbar semantics', async () => {
  const createRes = await fetch(`${BASE}/api/integrations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Progress A11y E2E',
      type: 'qbittorrent',
      enabled: true,
      refreshSeconds: 300,
      config: { max: 5 },
    }),
  });
  const { id } = (await createRes.json()) as { id: number };

  const page = await browser.newPage();
  try {
    await page.route(`**/api/integrations/${id}/data`, async (route) => {
      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          torrents: [
            { name: 'ubuntu.iso', progress: 42, dlSpeed: 1024, upSpeed: 0, state: 'downloading', hash: 'h1' },
          ],
          aggregateDlSpeed: 1024,
          aggregateUpSpeed: 0,
        }),
      });
    });

    await page.goto(BASE, { waitUntil: 'load' });
    const card = page.getByRole('button', { name: /Progress A11y E2E/ });
    await card.waitFor({ state: 'visible', timeout: 10_000 });
    await card.click();

    const dialog = page.locator('dialog[open]');
    await dialog.waitFor({ state: 'visible', timeout: 5_000 });

    const bar = dialog.getByRole('progressbar', { name: /ubuntu\.iso/ });
    await bar.waitFor({ state: 'visible', timeout: 5_000 });
    expect(await bar.getAttribute('aria-valuenow')).toBe('42');
    expect(await bar.getAttribute('aria-valuemin')).toBe('0');
    expect(await bar.getAttribute('aria-valuemax')).toBe('100');
  } finally {
    await page.close();
    await fetch(`${BASE}/api/integrations/${id}`, { method: 'DELETE' });
  }
}, 30_000);

e2eLocalOnly('an unreachable service announces its failure through an alert region', async () => {
  const createRes = await fetch(`${BASE}/api/integrations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Alert A11y E2E',
      type: 'adguard',
      enabled: true,
      refreshSeconds: 300,
      config: { url: 'http://127.0.0.1:9', username: 'x', password: 'y' },
    }),
  });
  const { id } = (await createRes.json()) as { id: number };

  const page = await browser.newPage();
  try {
    await page.route(`**/api/integrations/${id}/data`, async (route) => {
      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Unable to connect. Is the computer able to access the url?' }),
      });
    });
    await page.goto(BASE, { waitUntil: 'load' });

    const alert = page.getByRole('alert').filter({ hasText: 'Unable to connect' }).first();
    await alert.waitFor({ state: 'visible', timeout: 10_000 });
    expect(await alert.innerText()).toContain('Unable to connect');
  } finally {
    await page.close();
    await fetch(`${BASE}/api/integrations/${id}`, { method: 'DELETE' });
  }
}, 30_000);

// --- Responsive guards ----------------------------------------------------
// Horizontal overflow is the kind of bug nobody reports and everybody feels:
// the page rubber-bands sideways on a phone and the cause is one unshrinkable
// flex child three levels down. Cheaper to assert than to rediscover.

e2e('the board steps down through every column tier without overflowing', async () => {
  const page = await browser.newPage();
  const tiers = [
    { width: 390, columns: '1' },
    { width: 900, columns: '2' },
    { width: 1200, columns: '3' },
    { width: 1700, columns: '4' },
  ];

  for (const tier of tiers) {
    await page.setViewportSize({ width: tier.width, height: 900 });
    await page.goto(BASE, { waitUntil: 'load' });
    await page.locator('.card').first().waitFor({ state: 'visible', timeout: 10_000 });
    await page.waitForTimeout(300);

    const measured = await page.evaluate(() => ({
      columns: getComputedStyle(document.querySelector('.grid') as Element).columnCount,
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));

    expect(measured.columns, `column count at ${tier.width}px`).toBe(tier.columns);
    expect(
      measured.scrollWidth,
      `${tier.width}px viewport scrolls horizontally (content is ${measured.scrollWidth}px)`,
    ).toBeLessThanOrEqual(measured.clientWidth);
  }

  await page.close();
}, 60_000);

e2eLocalOnly('every control on a phone meets the 24px minimum tap target', async () => {
  const page = await browser.newPage();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(BASE, { waitUntil: 'load' });
  await page.locator('.card').first().waitFor({ state: 'visible', timeout: 10_000 });

  const undersized = await page.evaluate(() => {
    const small: string[] = [];
    for (const el of document.querySelectorAll('a[href],button:not([disabled]),input')) {
      const box = el.getBoundingClientRect();
      if (box.width === 0 || box.height === 0) continue;
      if (box.width < 24 || box.height < 24) {
        const name = (el.className || el.tagName)
          .toString()
          .split(' ')
          .filter((c) => !c.startsWith('svelte-'))
          .join('.');
        small.push(`${name} ${Math.round(box.width)}x${Math.round(box.height)}`);
      }
    }
    return [...new Set(small)];
  });

  expect(undersized).toEqual([]);
  await page.close();
}, 30_000);

e2e('reduced motion removes movement but keeps feedback', async () => {
  const calm = await browser.newPage({ reducedMotion: 'reduce' });
  await calm.goto(BASE, { waitUntil: 'load' });
  await calm.locator('.card').first().waitFor({ state: 'visible', timeout: 10_000 });

  const reduced = await calm.evaluate(() => {
    const read = (sel: string) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const style = getComputedStyle(el);
      return {
        animation: style.animationName,
        transitionProperty: style.transitionProperty,
        transitionDuration: style.transitionDuration,
      };
    };
    return { header: read('header.top'), page: read('.page'), button: read('.iconbtn') };
  });

  // Movement stops: the header no longer slides in from above.
  expect(reduced.header?.animation).toBe('none');
  // Feedback survives: a button still acknowledges hover and focus.
  expect(reduced.button?.transitionProperty).toContain('background-color');
  expect(reduced.button?.transitionDuration).not.toBe('0s');
  // The regression this guards: `transition: none` on everything, which is
  // what the rule used to do.
  expect(reduced.button?.transitionProperty).not.toContain('transform');
  await calm.close();

  // And with no preference expressed, the full motion language is intact.
  const lively = await browser.newPage({ reducedMotion: 'no-preference' });
  await lively.goto(BASE, { waitUntil: 'load' });
  await lively.locator('.card').first().waitFor({ state: 'visible', timeout: 10_000 });
  const full = await lively.evaluate(
    () => getComputedStyle(document.querySelector('header.top') as Element).animationName,
  );
  expect(full).toBe('slide-down');
  await lively.close();
}, 30_000);
