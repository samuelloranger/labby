import { z } from 'zod';
import { num, readJson, soft, TIMEOUT_MS, text } from './http';

const SearchSchema = z.object({
  hits: z.array(
    z.object({
      objectID: z.string(),
      title: text,
      url: text,
      num_comments: num,
      points: num,
      author: text,
      created_at_i: num,
    }),
  ),
});

export type HNPost = {
  id: string;
  title: string;
  url: string;
  comments: number;
  score: number;
  author: string;
  createdUtc: number;
};

export type HNConfig = { max?: number };

export type HNPayload = { posts: HNPost[] };

export async function getHackerNews(config: HNConfig = {}): Promise<HNPayload | { error: string }> {
  const limit = config.max ?? 15;
  return soft('Hacker News', async () => {
    // Algolia front-page search returns title/url/points/comments in one call —
    // no per-item fetches like the Firebase API needs.
    const res = await fetch(
      `https://hn.algolia.com/api/v1/search?tags=front_page&hitsPerPage=${limit}`,
      { signal: AbortSignal.timeout(TIMEOUT_MS) },
    );
    if (!res.ok) return { error: `Hacker News error: ${res.status}` };
    const json = await readJson(res, 'Hacker News', SearchSchema);
    const posts: HNPost[] = json.hits.map((h) => ({
      id: h.objectID,
      title: h.title ?? '',
      url: h.url || `https://news.ycombinator.com/item?id=${h.objectID}`,
      comments: h.num_comments ?? 0,
      score: h.points ?? 0,
      author: h.author ?? '',
      createdUtc: h.created_at_i ?? 0,
    }));
    return { posts };
  });
}
