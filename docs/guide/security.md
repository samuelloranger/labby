# Security

Labby has no login by default. Either keep it behind a reverse proxy restricted to your LAN or VPN (or forward-auth at the proxy), or turn on one of the built-in logins below (OIDC or single-user password). Anyone who can reach an unprotected Labby can read status and control integrated services.

## OIDC login (optional)

Labby can require sign-in through any OpenID Connect provider. Setting **any** `LABBY_OIDC_*` variable turns login on — the four required ones below must then all be set, or Labby refuses to start. Existing installs with none of them set are unaffected.

| Variable | Required | Description |
|---|---|---|
| `LABBY_OIDC_ISSUER` | yes | Provider issuer URL (`https://` only) |
| `LABBY_OIDC_CLIENT_ID` | yes | Client ID |
| `LABBY_OIDC_CLIENT_SECRET` | yes | Client secret (confidential client) |
| `LABBY_URL` | yes | Public URL of Labby, origin only, e.g. `https://labby.example.com` (`http://` only on `localhost`) |
| `LABBY_OIDC_SCOPES` | no | Default `openid email profile`. Add `offline_access` when your provider supports it — see below. |
| `LABBY_OIDC_ALLOWED_EMAILS` | no | Comma-separated emails allowed in (case-insensitive) |
| `LABBY_OIDC_ALLOWED_GROUPS` | no | Comma-separated groups allowed in (from the `groups` claim) |
| `LABBY_OIDC_SESSION_SECRET` | no | ≥ 32 characters. Keeps sessions valid across restarts. Unset: a restart sends users back through the provider (silent while their provider session is valid). |
| `OIDC_AUTH_REFRESH_INTERVAL` | no | Seconds between session checks with the provider. Default `900`. Without `offline_access` the session ends at the first check, so raise it (up to `86400`, the session lifetime) to sign in less often. |

- Register the redirect URI `<LABBY_URL>/auth/callback` with the provider, and `<LABBY_URL>/` as the post-logout redirect URI.
- `LABBY_URL` must be `https://` (session cookies are `Secure`); `http://` only works on `localhost`. Open Labby through `LABBY_URL` itself — signing in from a LAN IP or another hostname won't complete, since cookies are bound to that host.
- `offline_access` keeps sessions alive with the provider's refresh token; many providers only issue it when requested, and it must be listed in the provider's supported scopes or login fails with a scope error. Without it, users pass back through the provider every `OIDC_AUTH_REFRESH_INTERVAL` (15 minutes by default; silent while the provider session is valid, but the page reloads) — any unsaved form or in-progress action is lost when that happens. A longer interval also means a user removed from the allowlist or the provider keeps access until then. Even with `offline_access` and refresh-token rotation, many tabs refreshing at the same moment can occasionally send one tab back through sign-in.
- With neither allowlist set, anyone your provider authenticates for this client gets in — restrict access in the provider, or set an allowlist. A user matching either list is allowed.
- The email allowlist trusts the email claim your provider sends; if users can register themselves or change their email without verification, use `LABBY_OIDC_ALLOWED_GROUPS` instead.
- If any `LABBY_OIDC_*` variable is set but the configuration is incomplete or invalid, Labby refuses to start and logs which variable is wrong. It never falls back to running without login.
- The sign-out icon in the header ends the Labby session and, when the provider supports it, the provider session.
- Scripts calling the API are not supported while login is on: every `/api` request needs a browser session.

### Authentik

1. Applications → Providers → create an **OAuth2/OpenID Provider**: client type *Confidential*, redirect URI `<LABBY_URL>/auth/callback` (strict), signing key set.
2. Create an **Application** using that provider. Bind users or groups to it to control who can sign in.
3. `LABBY_OIDC_ISSUER` is the provider's *OpenID Configuration Issuer*, e.g. `https://auth.example.com/application/o/labby/`.
4. Authentik's `profile` scope includes `groups`, so `LABBY_OIDC_ALLOWED_GROUPS` works with the default scopes.
5. Set `LABBY_OIDC_SCOPES=openid email profile offline_access`. On the provider, select the `offline_access` scope mapping.

### Authelia

```yaml
identity_providers:
  oidc:
    claims_policies:
      labby:
        id_token: ['email', 'name', 'groups']
    clients:
      - client_id: 'labby'
        client_name: 'Labby'
        client_secret: '<hashed secret>'
        authorization_policy: 'two_factor'
        claims_policy: 'labby'
        redirect_uris: ['https://labby.example.com/auth/callback']
        consent_mode: 'implicit'
        scopes: ['openid', 'email', 'profile', 'groups']
        grant_types: ['authorization_code']
        token_endpoint_auth_method: 'client_secret_basic'
```

- `LABBY_OIDC_ISSUER` is your Authelia URL, e.g. `https://auth.example.com`.
- Set `LABBY_OIDC_SCOPES=openid email profile groups` to use group allowlists.
- Leave out `offline_access`. Authelia shows its consent screen on every sign-in that requests it, with no option to remember the choice. Set `OIDC_AUTH_REFRESH_INTERVAL=86400` instead so sessions last a day.
- Labby reads email and groups from the ID token; recent Authelia versions only put them there when a `claims_policy` lists them, as above.

## Password login (optional)

For installs without an OIDC provider, Labby can require a single password. Setting `LABBY_PASSWORD` or `LABBY_PASSWORD_HASH` turns login on; existing installs with neither set are unaffected. OIDC and password login are mutually exclusive: configuring both, or both password variables, makes Labby refuse to start.

| Variable | Required | Description |
|---|---|---|
| `LABBY_PASSWORD` | one of | Plain password, 15 characters by default, at most 256. Hashed with Argon2id at startup; never logged, persisted or sent to the browser. Use a unique password-manager-generated passphrase. |
| `LABBY_PASSWORD_MIN_LENGTH` | no | Minimum character count for `LABBY_PASSWORD`; defaults to `15`, can be set from `12` to `64`. |
| `LABBY_PASSWORD_HASH` | one of | Argon2id hash (19–256 MiB, 2–10 iterations) or bcrypt (cost 12–16). Generate one with Bun's `Bun.password.hash` and copy the hash line; surrounding whitespace is trimmed. |
| `LABBY_TRUST_PROXY` | no | `true` keys the per-client sign-in throttle by the first `X-Forwarded-For` entry instead of the socket address. Only enable it behind a reverse proxy that overwrites that header — see below. |
| `LABBY_URL` | yes | Public URL of Labby, origin only, e.g. `https://labby.example.com` (`http://` only on `localhost`) |

- If any `LABBY_PASSWORD*` variable is set but the configuration is missing or invalid (short password, invalid minimum, malformed or weak hash, missing `LABBY_URL`), Labby refuses to start and never falls back to running without login. `LABBY_PASSWORD_MIN_LENGTH=12` restores the earlier minimum. Passwords shorter than 15 characters are considered weak for password-only login; prefer OIDC with MFA when possible.
- A hash cannot prove the strength of the original password. Generate `LABBY_PASSWORD_HASH` from a unique password-manager-generated passphrase of at least 15 characters too.
- Sessions are server-side, last 7 days and use an `HttpOnly`, `SameSite=Lax`, `Secure` (except on `localhost`) cookie. On HTTPS the cookie uses the browser-enforced `__Host-` prefix. There is one session at a time: signing in again (another browser or device included) rotates the session and invalidates the previous one; sign-out clears it, and only the session holder can sign out. Restarting Labby signs you out.
- To change the password, update `LABBY_PASSWORD` (or `LABBY_PASSWORD_HASH`) in the environment and restart Labby; the restart also invalidates the current session. There is no in-UI password change.
- An empty `LABBY_PASSWORD=` / `LABBY_PASSWORD_HASH=` means password login is off, like the OIDC variables — Labby logs a warning at startup so an unset compose interpolation (`${LABBY_PASSWORD:-}`) cannot silently leave it unprotected.
- Sign-in allows 5 failed attempts per client address and 20 failed attempts across the whole Labby instance per 15-minute window. The blocking attempt and later attempts (even with the correct password) return `429` with `Retry-After` until the window resets; a successful sign-in clears both counters. These counters are in memory and reset when Labby restarts. Behind a reverse proxy every request comes from the proxy's address, so all clients share the per-address bucket too — an attacker can then keep you locked out with 5 attempts per window. Set `LABBY_TRUST_PROXY=true` to key that bucket by the forwarded client IP instead, but only when your proxy overwrites `X-Forwarded-For` (Caddy does by default): if clients can reach Labby directly or set the header themselves, they can spoof it to dodge the per-client limit (the instance-wide limit still applies).
- Password request bodies are limited to 1 KiB. Password verification runs asynchronously and at most two hash checks run concurrently, so login bursts cannot queue unbounded expensive work on the server.
- Password login does not add MFA. For internet-facing installs, prefer OIDC with MFA and put Labby behind a trusted TLS reverse proxy or VPN. The instance-wide throttle can temporarily lock out the single account, and its in-memory counters reset on restart.
- The password and hash stay in the server process: they are never logged, returned to the browser, written to `config/` or included in backups.
- Unauthenticated `/api` and SSE requests return `401`, exactly as with OIDC; scripts calling the API are not supported while login is on. SSE auth is checked when the stream connects: an already-open stream keeps receiving updates after sign-out, session rotation or expiry until it reconnects (the same limitation as OIDC).
- Cross-site writes are blocked by the same guard as the rest of Labby (see below).

## Cross-site requests

Labby always rejects `POST`/`PUT`/`PATCH`/`DELETE` requests that a browser sends on behalf of another website (via `Sec-Fetch-Site`, or `Origin` for older browsers). Requests from other subdomains of the same site are refused too — they are same-site, not same-origin. The Labby web app and non-browser clients such as scripts are unaffected.

## Credentials

Service credentials are stored server-side in `config/labby.db`, encrypted at rest with AES-256-GCM. The master key comes from `LABBY_MASTER_KEY` (32 bytes, hex or base64) or, when unset, from a generated `config/master.key` (mode 600) — back that file up with your config volume: losing it means re-entering your credentials. If the database holds encrypted credentials and the key is missing, Labby refuses to start: restore `config/master.key`, or set `LABBY_MASTER_KEY` to a new key (`openssl rand -hex 32`) and re-enter the credentials in Manage Services. Existing installs are encrypted automatically on the first startup after updating. The browser receives sanitized integration metadata and widget data, not the saved secret values.

## Backups

Backup files are written under `config/backups/` (mode 600) on the server. The browser only ever receives the file path, never the backup contents — back up that directory like you would `config/labby.db`. Secret fields are encrypted with AES-256-GCM before writing, using the method chosen at backup time:

- **Instance key** — the same `LABBY_MASTER_KEY` or `config/master.key` that protects the database. Restoring requires that same key; a missing or different key fails with a clear error and changes nothing.
- **Passphrase** — a key derived with scrypt and a random per-file salt. It restores on any host; the passphrase is never stored in the file, so losing it makes the backup unrecoverable. A wrong passphrase fails with a clear error and changes nothing.

Non-secret settings such as URLs, service names and the dashboard layout remain readable in the file. Old plaintext `version: 1` backups still restore.
