import { z } from 'zod';

export const TIMEOUT_MS = 15_000;

// Upstream fields are optional and nullable unless a widget cannot work without
// them, so an older or newer service version does not error over a missing one.
export const text = z.string().nullish();
export const num = z.number().nullish();
// For values the mappers put through String() / Number() anyway.
export const scalar = z.union([z.string(), z.number()]).nullish();

// The upstream answered, but not with the shape the client reads.
export class ResponseShapeError extends Error {}

// Messages name the field and the expected type, never an upstream value.
export function parseShape<S extends z.ZodType>(
  body: unknown,
  label: string,
  schema: S,
): z.output<S> {
  const parsed = schema.safeParse(body);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  const path = issue.path.join('.');
  const detail = `${path ? `${path}: ` : ''}${issue.message.replace(/^Invalid input: /, '')}`;
  throw new ResponseShapeError(`${label} returned an unexpected response (${detail})`);
}

// Read an upstream JSON body and validate it at the boundary.
export async function readJson<S extends z.ZodType>(
  res: Response,
  label: string,
  schema: S,
): Promise<z.output<S>> {
  let body: unknown;
  try {
    body = await res.json();
  } catch (err) {
    // Timeouts and dropped connections keep their own message.
    if (!(err instanceof SyntaxError)) throw err;
    throw new ResponseShapeError(`${label} returned an invalid response (not JSON)`);
  }
  return parseShape(body, label, schema);
}

// Trim, strip a trailing slash, treat empty as null. Non-string config
// (integration config is arbitrary JSON) is treated as missing, not thrown.
export function normalizeBase(url?: string): string | null {
  return (typeof url === 'string' ? url.trim().replace(/\/$/, '') : '') || null;
}

// Run a fetch flow; any thrown error becomes a soft { error } result.
// Fallback message is `${label} unreachable` when the throw is not an Error.
export async function soft<T>(label: string, fn: () => Promise<T>): Promise<T | { error: string }> {
  try {
    return await fn();
  } catch (err) {
    return { error: err instanceof Error ? err.message : `${label} unreachable` };
  }
}
