import { afterEach, describe, expect, test } from 'bun:test';
import { getRedditPosts } from './reddit';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function post(overrides: Record<string, unknown> = {}) {
  return {
    title: 'A post',
    permalink: '/r/selfhosted/comments/a/post/',
    author: 'bob',
    subreddit: 'selfhosted',
    created_utc: 1718452800,
    score: 42,
    num_comments: 7,
    ...overrides,
  };
}

function mockJson(bySub: Record<string, unknown[]>) {
  const calls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    calls.push(url.href);
    const sub = url.searchParams.get('subreddit') ?? '';
    const data = bySub[sub];
    if (!data) return new Response('not found', { status: 404 });
    return new Response(JSON.stringify({ data }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as unknown as typeof fetch;
  return calls;
}

describe('getRedditPosts', () => {
  test('returns empty posts when no subreddits configured', async () => {
    expect(await getRedditPosts({})).toEqual({ subreddit: '', posts: [] });
  });

  test('maps an Arctic Shift record to a post with real score and comments', async () => {
    mockJson({ selfhosted: [post()] });
    const result = await getRedditPosts({ subreddits: ['selfhosted'], max: 5 });
    expect('posts' in result).toBe(true);
    if (!('posts' in result)) return;
    expect(result.subreddit).toBe('selfhosted');
    expect(result.posts[0]).toEqual({
      title: 'A post',
      url: 'https://www.reddit.com/r/selfhosted/comments/a/post/',
      comments: 7,
      score: 42,
      author: 'bob',
      subreddit: 'r/selfhosted',
      createdUtc: 1718452800,
    });
  });

  test('queries the API with a per-subreddit limit and newest-first sort', async () => {
    const calls = mockJson({ homelab: [post({ subreddit: 'homelab' })] });
    await getRedditPosts({ subreddits: ['/r/homelab'], max: 3 });
    expect(calls.length).toBe(1);
    const url = new URL(calls[0]);
    expect(url.origin + url.pathname).toBe(
      'https://arctic-shift.photon-reddit.com/api/posts/search',
    );
    expect(url.searchParams.get('subreddit')).toBe('homelab');
    expect(url.searchParams.get('limit')).toBe('3');
    expect(url.searchParams.get('sort')).toBe('desc');
  });

  test('splits a merged "a+b" entry into one request each and dedupes', async () => {
    const calls = mockJson({
      homelab: [post({ subreddit: 'homelab' })],
      selfhosted: [post({ subreddit: 'selfhosted' })],
    });
    const result = await getRedditPosts({ subreddits: ['homelab+selfhosted', 'homelab'] });
    expect(calls.length).toBe(2);
    expect('posts' in result).toBe(true);
    if (!('posts' in result)) return;
    expect(result.subreddit).toBe('homelab+selfhosted');
    expect(result.posts.length).toBe(2);
  });

  test('merges results newest first and caps at max', async () => {
    mockJson({
      a: [post({ subreddit: 'a', created_utc: 100 })],
      b: [
        post({ subreddit: 'b', created_utc: 300 }),
        post({ subreddit: 'b', created_utc: 200, permalink: '/r/b/comments/c/older/' }),
      ],
    });
    const result = await getRedditPosts({ subreddits: ['a+b'], max: 2 });
    expect('posts' in result).toBe(true);
    if (!('posts' in result)) return;
    expect(result.posts.map((p) => p.createdUtc)).toEqual([300, 200]);
  });

  test('keeps working when one subreddit fails but another answers', async () => {
    mockJson({ good: [post({ subreddit: 'good' })] });
    const result = await getRedditPosts({ subreddits: ['good+missing'], max: 5 });
    expect('posts' in result).toBe(true);
    if (!('posts' in result)) return;
    expect(result.posts.length).toBe(1);
  });

  test('returns error when every subreddit fails', async () => {
    globalThis.fetch = (async () =>
      new Response('fail', { status: 503 })) as unknown as typeof fetch;
    expect(await getRedditPosts({ subreddits: ['selfhosted'] })).toEqual({
      error: 'Reddit feed unavailable',
    });
  });

  test('returns error when fetch throws', async () => {
    globalThis.fetch = (async () => {
      throw new Error('arctic shift down');
    }) as unknown as typeof fetch;
    expect(await getRedditPosts({ subreddits: ['selfhosted'] })).toEqual({
      error: 'Reddit feed unavailable',
    });
  });

  test('skips records without a title or permalink', async () => {
    mockJson({
      selfhosted: [
        post({ title: undefined }),
        post({ permalink: undefined }),
        post({ title: 'Kept', permalink: '/r/selfhosted/comments/k/kept/' }),
      ],
    });
    const result = await getRedditPosts({ subreddits: ['selfhosted'] });
    expect('posts' in result).toBe(true);
    if (!('posts' in result)) return;
    expect(result.posts.map((p) => p.title)).toEqual(['Kept']);
  });
});
