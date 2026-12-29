import { z } from 'zod';
import { ResponseShapeError, readJson, scalar, TIMEOUT_MS, text } from './http';

export type RedditPost = {
  title: string;
  url: string;
  comments: number;
  score: number;
  author: string;
  subreddit: string;
  createdUtc: number;
};

export type RedditConfig = { subreddits?: string[]; max?: number };

export type RedditPayload = { subreddit: string; posts: RedditPost[] };

// Reddit ended anonymous RSS on 2026-11-13 (`.rss` → 404 "Not Found"), and its
// public JSON 403s datacenter IPs, so neither is a source any more. Arctic Shift
// mirrors post data over a keyless public API and carries the score and comment
// counts the feeds never had.
const ARCTIC_SHIFT_SEARCH = 'https://arctic-shift.photon-reddit.com/api/posts/search';
const USER_AGENT = 'labby (+https://github.com/samuelloranger/labby)';

const PostSchema = z.object({
  title: text,
  permalink: text,
  author: text,
  subreddit: text,
  created_utc: scalar,
  score: scalar,
  num_comments: scalar,
});

const SearchSchema = z.object({ data: z.array(PostSchema).nullable() });

type ArcticPost = z.output<typeof PostSchema>;

function subredditName(part: string): string {
  return part.replace(/^\/?r\//, '').trim();
}

function toPost(raw: ArcticPost): RedditPost[] {
  if (!raw.title || !raw.permalink) return [];
  return [
    {
      title: raw.title,
      // Link the discussion, not the outbound URL: that is what the RSS feed
      // pointed at and what the widget's title link opens.
      url: `https://www.reddit.com${raw.permalink}`,
      comments: Number(raw.num_comments ?? 0),
      score: Number(raw.score ?? 0),
      author: raw.author ?? '',
      subreddit: raw.subreddit ? `r/${raw.subreddit}` : '',
      createdUtc: Number(raw.created_utc ?? 0),
    },
  ];
}

export async function getRedditPosts(
  config: RedditConfig,
): Promise<RedditPayload | { error: string }> {
  const entries = config.subreddits ?? [];
  const limit = config.max ?? 25;
  if (entries.length === 0) return { subreddit: '', posts: [] };

  // A configured entry may be "a+b+c" (Reddit's own multi-sub syntax); the API
  // takes one subreddit per request, so split and dedupe before fetching.
  const subs = [...new Set(entries.flatMap((entry) => entry.split('+').map(subredditName)))].filter(
    Boolean,
  );

  let anyFailed = false;
  let shapeError: string | undefined;
  const results = await Promise.all(
    subs.map(async (sub) => {
      try {
        const query = new URLSearchParams({ subreddit: sub, limit: String(limit), sort: 'desc' });
        const res = await fetch(`${ARCTIC_SHIFT_SEARCH}?${query}`, {
          headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (!res.ok) {
          anyFailed = true;
          return [] as RedditPost[];
        }
        const body = await readJson(res, 'Reddit', SearchSchema);
        return (body.data ?? []).flatMap(toPost);
      } catch (err) {
        anyFailed = true;
        if (err instanceof ResponseShapeError) shapeError = err.message;
        return [] as RedditPost[];
      }
    }),
  );

  // Merge all posts, sort by newest first, cap at limit
  const merged = results
    .flat()
    .sort((a, b) => b.createdUtc - a.createdUtc)
    .slice(0, limit);

  // If every sub failed and we have nothing to show, surface an error
  if (merged.length === 0 && anyFailed) {
    return { error: shapeError ?? 'Reddit feed unavailable' };
  }

  return { subreddit: subs.join('+'), posts: merged };
}
