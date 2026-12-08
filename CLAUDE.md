# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

Labby is a self-hosted homelab dashboard: one Bun process serving a JSON API, a Svelte SPA, and an SSE stream. No auth (it runs behind a LAN/VPN reverse proxy by design — see README security section). Config and service credentials live in a small SQLite database (`config/labby.db`, `src/server/db.ts`), seeded on first run via built-in migrations and editable from the Manage Services page (the Database icon in the header). All service credentials stay server-side; the browser only ever sees sanitized data.

## Commands

```bash
bun install && (cd src/web && bun install)   # deps live in two places: root + src/web/
bun run dev                              # API + watch on :8080 (does NOT serve the web SPA)
cd src/web && bun run dev                    # Vite dev server with /api proxied to :8080
bun test                                 # run all tests
bun test src/server/config/schema.test.ts   # run a single test file
bun run build                            # vendor-icons → build web → bundle server to dist/
bun run start                            # run the bundled dist/index.js (needs build first)
```

For real frontend dev, run **both** `bun run dev` and `cd src/web && bun run dev` — the Vite server proxies `/api` to the Hono server. The Hono server only serves the built SPA from `src/web/dist`, so `bun run dev` alone has no UI until you `bun run build`.

`bun run build` requires `scripts/vendor-icons.ts` to fetch from the dashboard-icons CDN (network needed); the Dockerfile also fetches the Manrope woff2.

## Architecture

**Single source of poll truth → broadcast → SSE.** The browser never polls on a timer. Flow:

1. `src/server/sse/scheduler.ts` runs one `setInterval` per **enabled integration row** at `row.refreshSeconds ?? def.defaultRefreshSeconds`. Each tick calls that row's registry `def.fetch(row.config)` and `hub.publish('int:${id}', data)` (or `{ error }` on failure).
2. `src/server/sse/hub.ts` (`BroadcastHub`) caches the latest payload per stream key and fans it out to all subscribers.
3. `GET /api/stream` (in `app.ts`, via Hono `streamSSE`) replays the cached snapshot on connect (instant widget fill), then streams live updates as named SSE events (event name = the `int:${id}` key); 15s `: ping` keepalive.
4. `src/web/src/lib/stores.ts` opens **one** `EventSource`, parses `int:${id}` event names, and routes each to a per-integration Svelte store (`Map<id, store>`), flipping `streamConnected`/`stale` on drop (EventSource auto-reconnects).

**Integrations — not channels — are the unit.** Each widget is an integration *row* in the DB (`id`, `type`, `config`, `enabled`, `refreshSeconds`, `position`). `src/server/integrations/registry.ts` `INTEGRATIONS`, keyed by `IntegrationType` (`monitor`, `docker`, `qbittorrent`, …), is the real contract: it maps each type to `{ label, defaultRefreshSeconds, fields, fetch, actions? }`. SSE event name, hub cache key, store key, and scheduler timer all key off the row **id** (`int:${id}`) — so adding a new *instance* touches nothing (the scheduler picks it up on the next `startScheduler()`); adding a new *type* means one entry in `INTEGRATIONS` plus its integration client and web widget. (`Channel` / `ChannelPayload` in `src/server/types.ts` are legacy payload-shape aliases, **not** a routing contract — `type Channel = string`.)

**REST endpoints coexist with SSE.** `GET /api/*` endpoints are the initial-render fallback and are reused by the scheduler internally. After any `POST` action (container start/stop/restart, torrent pause/resume, adguard protection), `app.ts` calls `refreshIntegration(id)` to force an immediate refresh + broadcast so the UI updates without waiting for the next tick. Integration add/edit/delete/reorder calls `startScheduler()`, which re-reads the rows and rebuilds all timers.

**Config is DB-backed, validated, and never crashes.** `src/server/config/loader.ts` holds a module-level `ConfigState` (`{ok:true,config}` or `{ok:false,error}`) and notifies listeners via `onConfigChange`. The whole dashboard JSON is stored in the `settings` table under the `dashboard` key; `readConfigRaw` reads it (built-in migrations seed the default on first run). `saveThemeSettings` (via `POST /api/theme`) validates the merged config, then writes it back; call `reloadConfig()` to re-read. (The scheduler's timers key off integration rows, not this dashboard config — they rebuild via `startScheduler()` on integration CRUD, see above.) `src/server/config/schema.ts` is the Zod schema (discriminated union on widget `type`) plus helpers: `collectMonitorSites` (dedupes by `checkUrl`), `collectDownloadClients`, `hasWidgetType`, `sanitizeDashboard`. Invalid config → error state, server keeps running and widgets show an error.

**Settings & credentials.** `src/server/db.ts` is a tiny `bun:sqlite` wrapper (`getSetting`/`setSetting`/`deleteSetting`) over a `settings(key, value)` table at `config/labby.db` (override with `LABBY_DB_PATH`). Service credentials and per-instance settings live on the integration row itself: the Manage Services page reads them with `GET /api/integrations` (which strips fields marked `secret`) and writes them with `POST`/`PUT`/`DELETE /api/integrations`; on update, `preserveSecrets` keeps a stored secret when the form leaves it blank. Secrets are encrypted at rest with AES-256-GCM in `src/server/secrets.ts`, keyed by `LABBY_MASTER_KEY` (64 hex characters, or base64 of 32 bytes; an unusable value exits at startup) or a generated `config/master.key`; if that file cannot be created, the server keeps running and those values stay plaintext. **The container must run as the uid that owns the mounted `config/` dir, or writes fail with `SQLITE_READONLY`** (see README/compose: `user: "1000:1000"`).

**Integrations are isolated and fail soft.** Each file in `src/server/integrations/` reads its own env vars and returns `Payload | { error: string }` — never throws to the route. Missing env → `{ error: '... not configured' }`; unreachable service → caught `{ error }`. One dead integration must never blank the board. Each integration normalizes its upstream API into the shared `*Payload` types in `types.ts`. Protocol quirks handled per file: Docker splits read host (`DOCKER_RO_HOST`) vs write host (`DOCKER_RW_HOST`) and demuxes log frame headers; qBittorrent keeps a SID and supports both pause/resume and 5.x stop/start names; Transmission handles the 409 `X-Transmission-Session-Id` handshake.

**Theming is first-paint, zero-flash.** `src/web/index.html` carries `data-theme="__LABBY_THEME__"`. `app.ts` middleware string-replaces that token from the `labby_theme` cookie (else config `theme.default`, emitting `""` for "system" so the inline resolver script falls back to OS/localStorage). `POST /api/theme` sets/clears the cookie.

## Conventions

- **TypeScript strict everywhere.** Validate config and external responses with Zod / defensive parsing.
- **Types are duplicated by design** between `src/server/types.ts` and `src/web/src/lib/stores.ts` (server and web are separate build roots with separate tsconfigs — no shared import). Keep them in sync when changing a payload shape.
- **`@server/*` path alias** maps to `src/server/*` (root tsconfig). The web app uses `$lib` → `src/web/src/lib`.
- **Tests** are colocated (`*.test.ts`) and mock `fetch`; write the test alongside the integration client / schema change.
- **Icons:** the `icon` field is a prefixed string resolved by `src/web/src/components/Icon.svelte` — `di:` (vendored dashboard-icons, CDN fallback), `http(s)://` / `/path` (custom image), `sh:` (selfh.st), `lucide:` (inline SVG, also the universal fallback). `di:` slugs used in config must be added to the `SLUGS` array in `scripts/vendor-icons.ts` to be vendored at build time.

## Design

CSS tokens live in `src/web/src/app.css`. `backdrop-filter` (glass) is used only on the header and cards. Every widget implements loading / error / empty / ready states and respects reduced-motion.

## Deployment

Tag-triggered ghcr image; the deployed stack lives in a separate host-side directory, not in this repo. See the `deploying-labby` skill (`.claude/skills/deploying-labby/SKILL.md`) before shipping — the SQLite config DB is host-only state.
