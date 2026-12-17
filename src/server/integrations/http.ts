export const TIMEOUT_MS = 15_000;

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
