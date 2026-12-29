import { z } from 'zod';
import { normalizeBase, num, TIMEOUT_MS } from './http';

export type DockerConfig = { roHost?: string; rwHost?: string; show?: 'all' | 'running' };

// A read or write target. `unix` is set when talking to a Docker socket file
// directly (Bun's fetch dials it); otherwise it's a normal http(s) base URL.
export type DockerTarget = { base: string; unix?: string };

export function dockerHost(host: string | undefined): DockerTarget | null {
  const h = normalizeBase(host);
  if (!h) return null;
  // A unix:// scheme or a bare filesystem path means the Docker socket itself —
  // no TCP proxy needed. The URL host is ignored by Bun when `unix` is set.
  if (h.startsWith('unix://') || h.startsWith('/')) {
    // Strip the scheme plus any authority part (`unix://localhost/run/x.sock`),
    // keeping the absolute socket path.
    return { base: 'http://localhost', unix: h.replace(/^unix:\/\/[^/]*/, '') };
  }
  return { base: h.replace(/^tcp:\/\//, 'http://') };
}

export async function dockerFetch(
  target: DockerTarget,
  path: string,
  init?: RequestInit,
): Promise<Response> {
  const url = `${target.base}${path}`;
  // `unix` is Bun's fetch extension for dialing a socket file (typed by bun-types).
  return fetch(url, {
    ...init,
    unix: target.unix,
    signal: init?.signal ?? AbortSignal.timeout(TIMEOUT_MS),
  });
}

export function demuxDockerLogs(buffer: ArrayBuffer): string {
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let offset = 0;
  while (offset + 8 <= view.byteLength) {
    // Multiplexed (non-TTY) frames begin with an 8-byte header: a stream-type
    // byte (0=stdin, 1=stdout, 2=stderr) followed by three zero bytes, then a
    // big-endian uint32 length. A TTY-enabled container emits a raw, headerless
    // stream — detect that and decode the whole buffer as plain text instead of
    // misreading log bytes as frame sizes.
    const streamType = bytes[offset];
    if (
      streamType > 2 ||
      bytes[offset + 1] !== 0 ||
      bytes[offset + 2] !== 0 ||
      bytes[offset + 3] !== 0
    ) {
      return decoder.decode(buffer);
    }
    const size = view.getUint32(offset + 4, false);
    offset += 8;
    if (offset + size > view.byteLength) break;
    chunks.push(decoder.decode(new Uint8Array(buffer, offset, size)));
    offset += size;
  }
  if (chunks.length === 0) {
    return decoder.decode(buffer);
  }
  return chunks.join('');
}

export const ContainerListSchema = z.array(
  z.object({
    Id: z.string(),
    Names: z.array(z.string()),
    Image: z.string(),
    State: z.string(),
    Status: z.string(),
  }),
);

const cpuUsage = z.object({ total_usage: num }).nullish();

export const StatsSchema = z.object({
  cpu_stats: z.object({ cpu_usage: cpuUsage, system_cpu_usage: num, online_cpus: num }).nullish(),
  precpu_stats: z.object({ cpu_usage: cpuUsage, system_cpu_usage: num }).nullish(),
});

export const InspectSchema = z.object({ State: z.object({ ExitCode: num }).nullish() });

export type DockerContainerStats = z.output<typeof StatsSchema>;

export function calcCpuPercent(stats: DockerContainerStats): number | null {
  const cpu = stats.cpu_stats;
  const pre = stats.precpu_stats;
  if (!cpu?.cpu_usage?.total_usage || !pre?.cpu_usage?.total_usage) return null;
  const cpuDelta = cpu.cpu_usage.total_usage - pre.cpu_usage.total_usage;
  const sysDelta = (cpu.system_cpu_usage ?? 0) - (pre.system_cpu_usage ?? 0);
  if (sysDelta <= 0 || cpuDelta < 0) return null;
  const cpus = cpu.online_cpus ?? 1;
  return Math.round((cpuDelta / sysDelta) * cpus * 1000) / 10;
}

export function normalizeContainerName(names: string[]): string {
  const name = names[0] ?? 'unknown';
  return name.replace(/^\//, '');
}
