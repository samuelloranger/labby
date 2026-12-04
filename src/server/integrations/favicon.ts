import { TIMEOUT_MS } from './http';

// ponytail: regex parse, not a full HTML parser — swap in a parser if it misses real-world sites
const LINK_ICON_RE = /<link[^>]+rel=["'][^"']*\bicon\b[^"']*["'][^>]*>/i;
const HREF_RE = /href=["']([^"']+)["']/i;

const MAX_HTML_BYTES = 512 * 1024;

// ponytail: literal-host SSRF guard, not DNS-rebind proof — blocks the obvious
// loopback/private/link-local (incl. cloud metadata 169.254.169.254) targets a
// bookmark URL could otherwise point the server at. IPv4-mapped IPv6
// (`[::ffff:127.0.0.1]` → `[::ffff:7f00:1]`) is judged as the IPv4 it dials.
// Unspecified `[::]` is blocked too: Linux dials it as loopback, and the
// expanded form `[0:0:0:0:0:0:0:0]` serializes to `[::]`. A trailing dot is a
// fully-qualified name (`localhost.` → loopback like `localhost`), so it is
// stripped before matching.
// Redirects still `follow`, so a public host redirecting to a private IP is not
// covered; upgrade to a resolve-then-check + redirect:'manual' loop if that
// becomes a real concern.
function isBlockedIpv4(host: string): boolean {
  if (host === '0.0.0.0') return true;
  if (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true;
  if (/^169\.254\./.test(host)) return true;
  return false;
}

// WHATWG URL turns [::ffff:127.0.0.1] into [::ffff:7f00:1]. That still connects
// to 127.0.0.1, but the literal-host regexes above never see "127.".
function ipv4Mapped(host: string): string | null {
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (hex) {
    const hi = Number.parseInt(hex[1], 16);
    const lo = Number.parseInt(hex[2], 16);
    return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
  }
  // Defensive only: WHATWG URL always writes the embedded IPv4 as two hex groups.
  const dotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(host);
  return dotted ? dotted[1] : null;
}

function isBlockedHost(hostname: string): boolean {
  const h = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (h === '::' || h === '::1') return true;
  if (isBlockedIpv4(h)) return true;
  const mapped = ipv4Mapped(h);
  if (mapped && isBlockedIpv4(mapped)) return true;
  if (/^(fc|fd)[0-9a-f]{2}:/.test(h) || /^fe80:/.test(h)) return true;
  return false;
}

export async function resolveFavicon(pageUrl: string): Promise<{ icon: string | null }> {
  let base: URL;
  try {
    base = new URL(pageUrl);
    if (base.protocol !== 'http:' && base.protocol !== 'https:') return { icon: null };
    if (isBlockedHost(base.hostname)) return { icon: null };
  } catch {
    return { icon: null };
  }

  const fallback = new URL('/favicon.ico', base).href;

  try {
    const res = await fetch(base.href, {
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirect: 'follow',
    });
    if (!res.ok) return { icon: fallback };
    // Cap how much we buffer: a hostile/misconfigured host could stream MBs.
    if (Number(res.headers.get('content-length') ?? 0) > MAX_HTML_BYTES) return { icon: fallback };
    const html = (await res.text()).slice(0, MAX_HTML_BYTES);
    const tag = LINK_ICON_RE.exec(html);
    const href = tag ? HREF_RE.exec(tag[0])?.[1] : undefined;
    if (href) {
      try {
        return { icon: new URL(href, base).href };
      } catch {
        return { icon: fallback };
      }
    }
    return { icon: fallback };
  } catch {
    // unreachable host / timeout: still offer the conventional path
    return { icon: fallback };
  }
}
