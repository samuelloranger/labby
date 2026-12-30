<p align="center">
  <img src="src/web/public/icons/labby.svg" width="96" alt="Labby logo" />
</p>

<h1 align="center">Labby</h1>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/github/license/samuelloranger/labby" alt="License: MIT" /></a>
  <a href="https://github.com/samuelloranger/labby/releases"><img src="https://img.shields.io/github/v/release/samuelloranger/labby" alt="Latest release" /></a>
  <a href="https://github.com/samuelloranger/labby/actions/workflows/docker.yml"><img src="https://github.com/samuelloranger/labby/actions/workflows/docker.yml/badge.svg" alt="Docker build" /></a>
  <a href="https://github.com/samuelloranger/labby/pkgs/container/labby"><img src="https://img.shields.io/badge/ghcr.io-labby-2496ED?logo=docker&logoColor=white" alt="Container image" /></a>
  <a href="https://buymeacoffee.com/samlo122"><img src="https://img.shields.io/badge/Buy%20me%20a%20coffee-FFDD00?logo=buymeacoffee&logoColor=black" alt="Buy me a coffee" /></a>
</p>

![Dashboard Screenshot](docs/screenshot.png)

A self-hosted homelab dashboard — lightweight like [Glance](https://github.com/glanceapp/glance), interactive like [Homarr](https://github.com/homarr-labs/homarr). One Bun process, one container, config stored in a small SQLite database and editable in-app.

## Features

- **Widgets** — service monitor, Docker, qBittorrent/Transmission, SABnzbd, AdGuard, Jellyfin, Emby, Plex, Beszel, Radarr, Sonarr, Seerr, Rawkoon, C411, weather, calendar, speedtest, SiteWatcher, bookmarks, Reddit, Hacker News, Home Assistant (load and pick entities in-app, basic on/off and activate controls)
- **Live updates** — server polls integrations and pushes changes over SSE (no client-side polling)
- **Interactive** — start/stop containers, pause/resume torrents, toggle AdGuard protection
- **Config & credentials** — stored in SQLite (`config/labby.db`), Zod-validated, secrets encrypted at rest (AES-256-GCM); edit service URLs/keys from the in-app Manage Services page
- **Theming** — named color schemes saved to the DB; no flash on first paint

## Security

**Login is off by default.** Out of the box Labby has no authentication: run it behind a reverse proxy restricted to your LAN or VPN, or protect it with forward-auth at the proxy. Anyone who can reach an unprotected Labby can read status and control integrated services.

**Optional OIDC login.** Set `LABBY_OIDC_ISSUER`, `LABBY_OIDC_CLIENT_ID`, `LABBY_OIDC_CLIENT_SECRET` and `LABBY_URL` and Labby requires sign-in through any OpenID Connect provider (Authentik, Authelia, Keycloak, Pocket ID, …). Requires HTTPS. See the [security guide](docs/guide/security.md) for provider setup and the optional email/group allowlist.

**Optional password login.** For installs without an OIDC provider, set `LABBY_PASSWORD` (15+ characters by default) or `LABBY_PASSWORD_HASH` and `LABBY_URL` to require a single-user password. Set `LABBY_PASSWORD_MIN_LENGTH` to tune the plain-password minimum from 12 to 64. Off by default, rate-limited, and refuses to start on invalid or conflicting configuration — see the [security guide](docs/guide/security.md#password-login-optional).

Writes sent by another website through your browser (cross-site requests) are always rejected.

**Secrets encrypted at rest.** Integration secrets (API keys, tokens, passwords) are encrypted in `config/labby.db` with AES-256-GCM before being written. The master key comes from `LABBY_MASTER_KEY` (32 bytes, hex or base64) or, when unset, from a generated `config/master.key` (mode 600) — back that file up with your config volume, because losing it means re-entering your credentials. Existing installs are encrypted automatically on the first startup after updating.

**Encrypted backups.** Backup files are written under `config/backups/` (mode 600) on the server, never returned in an API response. Secret fields are encrypted with AES-256-GCM using either the **instance key** (the same `LABBY_MASTER_KEY` or `config/master.key` — restoring requires that key) or a **passphrase** (key derived with scrypt and a per-file salt — restores on any host with the passphrase, which is never stored). Choose the method in the Backup panel. Old plaintext `version: 1` backups still restore.

## Quick start

Labby runs as a single container. Copy [`docker-compose.yml`](docker-compose.yml) and start it:

```bash
docker compose up -d
```

```yaml
services:
  labby:
    image: ghcr.io/samuelloranger/labby:latest
    restart: unless-stopped
    ports:
      - "8080:8080"
    volumes:
      - ./config:/app/config
```

`:latest` is the newest release. `:next` is built from every push to `main` once CI passes: newer, unreleased, and it may apply database migrations that an older image cannot read.

Open `http://localhost:8080`, then add your service URLs and credentials on the **Manage Services** page (the Database icon in the header). On first run Labby seeds its SQLite DB (`config/labby.db`) with a default layout via built-in migrations; everything you configure is stored there, in the mounted `config/` volume.

> **`config/` must be writable by the user the container runs as.** If the DB errors with `SQLITE_READONLY`, set `user: "<uid>:<gid>"` in `docker-compose.yml` to match the owner of `config/`. Without OIDC or password login configured, keep Labby behind a LAN/VPN reverse proxy (see [Security](#security)).

## Build from source

Requires [Bun](https://bun.sh) (`curl -fsSL https://bun.sh/install | bash`).

```bash
bun install && (cd src/web && bun install)
bun run build
bun run start
```

## Configuration

User config lives in the SQLite database. Invalid config shows an error state instead of crashing the server.

Service credentials and per-instance settings (monitor sites, weather location, Docker hosts, download client URLs, etc.) are stored in the **`integrations`** table. Dashboard widgets reference an integration by `integrationId` and only carry display options (title, layout style, max items). Poll cadence is set per integration row (`refreshSeconds`), not in the dashboard JSON.

Configure everything from the **Manage Services** page — no `.env` file or flat env-var keys.

### Built-in integrations

Labby ships with a growing collection of integrations for the apps and services that usually live in a homelab:

<div align="center">
<table>
<tbody>
<tr>

<td align="center">
<a href="https://icalendar.org/" target="_blank" rel="noreferrer noopener">
  <img src="https://api.iconify.design/lucide/calendar-days.svg" alt="Calendar" width="90" height="90" />
  <br/>
  <p align="center">Calendar</p>
</a>
<td align="center">
<a href="#built-in-integrations">
  <img src="https://api.iconify.design/lucide/bookmark.svg" alt="Bookmarks" width="90" height="90" />
  <br/>
  <p align="center">Bookmarks</p>
</a>
</td>
<td align="center">
<a href="#built-in-integrations">
  <img src="src/web/public/icons/labby.svg" alt="Monitor" width="90" height="90" />
  <br/>
  <p align="center">Monitor</p>
</a>
</td>
<td align="center">
<a href="https://www.docker.com/" target="_blank" rel="noreferrer noopener">
  <img src="src/web/public/icons/di/docker.svg" alt="Docker" width="90" height="90" />
  <br/>
  <p align="center">Docker</p>
</a>
</td>
<td align="center">
<a href="https://www.qbittorrent.org/" target="_blank" rel="noreferrer noopener">
  <img src="src/web/public/icons/di/qbittorrent.svg" alt="qBittorrent" width="90" height="90" />
  <br/>
  <p align="center">qBittorrent</p>
</a>
</td>
</tr>
<tr>
<td align="center">
<a href="https://transmissionbt.com/" target="_blank" rel="noreferrer noopener">
  <img src="src/web/public/icons/di/transmission.svg" alt="Transmission" width="90" height="90" />
  <br/>
  <p align="center">Transmission</p>
</a>
</td>
<td align="center">
<a href="https://sabnzbd.org/" target="_blank" rel="noreferrer noopener">
  <img src="src/web/public/icons/di/sabnzbd.svg" alt="SABnzbd" width="90" height="90" />
  <br/>
  <p align="center">SABnzbd</p>
</a>
</td>
<td align="center">
<a href="https://adguard.com/en/adguard-home/overview.html" target="_blank" rel="noreferrer noopener">
  <img src="src/web/public/icons/di/adguard-home.svg" alt="AdGuard Home" width="90" height="90" />
  <br/>
  <p align="center">AdGuard<br/>Home</p>
</a>
</td>
<td align="center">
<a href="https://jellyfin.org/" target="_blank" rel="noreferrer noopener">
  <img src="src/web/public/icons/di/jellyfin.svg" alt="Jellyfin" width="90" height="90" />
  <br/>
  <p align="center">Jellyfin</p>
</a>
</td>
<td align="center">
<a href="https://emby.media/" target="_blank" rel="noreferrer noopener">
  <img src="src/web/public/icons/di/emby.svg" alt="Emby" width="90" height="90" />
  <br/>
  <p align="center">Emby</p>
</a>
</td>
</tr>
<tr>
<td align="center">
<a href="https://www.plex.tv/" target="_blank" rel="noreferrer noopener">
  <img src="src/web/public/icons/di/plex.svg" alt="Plex" width="90" height="90" />
  <br/>
  <p align="center">Plex</p>
</a>
</td>
<td align="center">
<a href="https://beszel.dev/" target="_blank" rel="noreferrer noopener">
  <img src="src/web/public/icons/di/beszel.svg" alt="Beszel" width="90" height="90" />
  <br/>
  <p align="center">Beszel</p>
</a>
</td>
<td align="center">
<a href="https://radarr.video/" target="_blank" rel="noreferrer noopener">
  <img src="src/web/public/icons/di/radarr.svg" alt="Radarr" width="90" height="90" />
  <br/>
  <p align="center">Radarr</p>
</a>
</td>
<td align="center">
<a href="https://sonarr.tv/" target="_blank" rel="noreferrer noopener">
  <img src="src/web/public/icons/di/sonarr.svg" alt="Sonarr" width="90" height="90" />
  <br/>
  <p align="center">Sonarr</p>
</a>
</td>
<td align="center">
<a href="https://github.com/samuelloranger/rawkoon" target="_blank" rel="noreferrer noopener">
  <img src="https://github.com/samuelloranger/rawkoon/raw/main/apps/web/public/icon.svg" alt="Rawkoon" width="90" height="90" />
  <br/>
  <p align="center">Rawkoon</p>
</a>
</td>
</tr>
<tr>
<td align="center">
<a href="https://openweathermap.org/" target="_blank" rel="noreferrer noopener">
  <img src="src/web/public/icons/openweather.png" alt="Weather" width="90" height="90" />
  <br/>
  <p align="center">Weather</p>
</a>
</td>
<td align="center">
<a href="https://docs.speedtest-tracker.dev/" target="_blank" rel="noreferrer noopener">
  <img src="src/web/public/icons/speedtest-tracker.svg" alt="Speedtest Tracker" width="90" height="90" />
  <br/>
  <p align="center">Speedtest<br/>Tracker</p>
</a>
</td>
</td>
<td align="center">
<a href="https://www.reddit.com/" target="_blank" rel="noreferrer noopener">
  <img src="src/web/public/icons/di/reddit.svg" alt="Reddit" width="90" height="90" />
  <br/>
  <p align="center">Reddit</p>
</a>
</td>
<td align="center">
<a href="https://news.ycombinator.com/" target="_blank" rel="noreferrer noopener">
  <img src="src/web/public/icons/di/hacker-news.svg" alt="Hacker News" width="90" height="90" />
  <br/>
  <p align="center">Hacker<br/>News</p>
</a>
</td>
</tr>
</tbody>
</table>
</div>

Most integrations ask for a base URL and either an API key, token, or username/password. Monitor and bookmarks rows accept lists of sites/links with optional per-item icons; Weather accepts an OpenWeather key plus city or coordinates; Hacker News has no required config.

You can add multiple integrations of the same type (e.g. two Radarr instances) — each gets its own row, poll interval, and SSE channel (`int:<id>`).

#### Docker host

The **Read host** / **Write host** fields accept either:

- A **TCP endpoint** — `tcp://host:2375` or `http://host:2375`. Docker does **not** expose this by default; point it at a [docker-socket-proxy](https://github.com/Tecnativa/docker-socket-proxy) (recommended — lets you allow reads but deny writes) or at a daemon with the TCP API enabled.
- A **unix socket** — `/var/run/docker.sock` or `unix:///var/run/docker.sock`, mounted into the Labby container. No proxy needed; point both **Read host** and **Write host** at the socket.

> **The socket grants full, root-equivalent control of the Docker daemon** ([docs](https://docs.docker.com/engine/security/protect-access/)). A `:ro` bind mount only makes the socket *file* read-only on the host — it does **not** restrict the Docker API, so anything that can reach the socket can still start/stop/delete containers. It is **not** a read-only connection. If you want true read/write separation (allow status, deny control), use the [docker-socket-proxy](https://github.com/Tecnativa/docker-socket-proxy) TCP option above instead and point **Write host** at a proxy that denies POST. The container must also be able to reach the socket — run Labby as a uid in the `docker` group, or matching the socket's owner.

### Icons

The `icon` field accepts prefixed strings:

| Prefix     | Example                                                           |
| ---------- | ----------------------------------------------------------------- |
| `di:`      | `di:jellyfin` — dashboard-icons (vendored at build, CDN fallback) |
| `sh:`      | `sh:immich` — selfh.st                                            |
| `lucide:`  | `lucide:film` — built-in line icon                                |
| URL / path | `https://…` or `/icons/custom.svg`                                |

### Refresh intervals

Set poll cadence per integration on the Manage Services page (`refreshSeconds`; defaults come from the integration type). The browser receives updates via SSE, not its own timers.

### Widget layout & mobile order

Tap the grid icon (**Arrange widgets**) in the header to rearrange the dashboard in place: drag a card by its grip handle, use the ↑/↓ buttons on each card, or focus a grip and press **Space** to pick the card up, arrow keys to move it, **Space** again to drop, and **Escape** to cancel. Changes save immediately, with Undo, Cancel (restore the order from before arranging), and Reset in the arrange bar. The same order can also be set from the Manage Services page.

Phones (720px and under) get their **own order**, because a single column buries the widgets you check first. Edit it in Manage Services → **Mobile order** with the ↑/↓ buttons or the position picker, or directly on the phone with Arrange mode — either way the desktop order is untouched, and desktop changes never overwrite a custom mobile order. **Use desktop order** clears the custom mobile order and phones follow the desktop again. Until you customize it, phones simply follow the desktop order, exactly as before this feature existed. Disabled integrations keep their place in both orders but stay hidden, newly added ones appear at the end, and both orders are included in backups.

## Development

```bash
bun run dev              # API on :8080 (watch mode)
cd src/web && bun run dev    # Vite dev server, proxies /api → :8080
bun test
```

For frontend work, run **both** dev servers. `bun run dev` alone does not serve the SPA until you `bun run build`.

Want to contribute? **Adding an integration is the ideal first PR** — [CONTRIBUTING.md](CONTRIBUTING.md) walks you through it end to end.

## Stack

- **Runtime** — Bun, TypeScript (strict)
- **Backend** — Hono (JSON API, static SPA, SSE)
- **Frontend** — Svelte 5, Vite
- **Config** — SQLite (`bun:sqlite`), Zod validation, automatically seeded via migrations

## Support

If Labby is useful to you, consider [buying me a coffee](https://buymeacoffee.com/samlo122) ☕ — it keeps the project going.

## License

MIT
