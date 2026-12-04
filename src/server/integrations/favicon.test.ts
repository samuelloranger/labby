import { afterEach, describe, expect, it } from 'bun:test';
import { resolveFavicon } from './favicon';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function mockHtml(html: string) {
  globalThis.fetch = (async () =>
    new Response(html, { headers: { 'content-type': 'text/html' } })) as unknown as typeof fetch;
}

describe('resolveFavicon', () => {
  it('parses <link rel="icon"> and resolves to an absolute URL', async () => {
    mockHtml('<html><head><link rel="icon" href="/assets/fav.png"></head></html>');
    const out = await resolveFavicon('https://example.com/dashboard');
    expect(out.icon).toBe('https://example.com/assets/fav.png');
  });

  it('falls back to /favicon.ico when no link tag is present', async () => {
    mockHtml('<html><head></head></html>');
    const out = await resolveFavicon('https://example.com/x/y');
    expect(out.icon).toBe('https://example.com/favicon.ico');
  });

  it('returns null icon when the URL is invalid', async () => {
    const out = await resolveFavicon('not a url');
    expect(out.icon).toBeNull();
  });

  it('returns fallback icon when the fetch throws', async () => {
    globalThis.fetch = (async () => {
      throw new Error('network');
    }) as unknown as typeof fetch;
    const out = await resolveFavicon('https://example.com');
    expect(out.icon).toBe('https://example.com/favicon.ico');
  });

  it('does not fetch loopback, private, or IPv4-mapped forms of those', async () => {
    let called = false;
    globalThis.fetch = (async () => {
      called = true;
      return new Response('<link rel="icon" href="/SECRET">', {
        headers: { 'content-type': 'text/html' },
      });
    }) as unknown as typeof fetch;

    const blocked = [
      'http://127.0.0.1/admin',
      'http://10.1.2.3/',
      'http://192.168.1.1/',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::1]/',
      'http://[::]/',
      'http://[0:0:0:0:0:0:0:0]/',
      'http://[::ffff:127.0.0.1]/',
      'http://[::ffff:7f00:1]/',
      'http://[::ffff:a9fe:a9fe]/',
      'http://[::ffff:a00:1]/',
      // Trailing dot = fully-qualified name; resolvers strip it.
      'http://localhost./',
      'http://LOCALHOST./',
      'http://a.localhost./',
    ];
    for (const url of blocked) {
      called = false;
      const out = await resolveFavicon(url);
      expect(out.icon).toBeNull();
      expect(called).toBe(false);
    }
  });

  it('still fetches a public IPv4-mapped address', async () => {
    let called = false;
    globalThis.fetch = (async () => {
      called = true;
      return new Response('<link rel="icon" href="/ok.png">', {
        headers: { 'content-type': 'text/html' },
      });
    }) as unknown as typeof fetch;
    const out = await resolveFavicon('http://[::ffff:8.8.8.8]/');
    expect(called).toBe(true);
    expect(out.icon).toBe('http://[::ffff:808:808]/ok.png');
  });
});
