import type { DockerContainer, DockerPayload } from '../types';
import {
  ContainerListSchema,
  calcCpuPercent,
  type DockerConfig,
  demuxDockerLogs,
  dockerFetch,
  dockerHost,
  InspectSchema,
  normalizeContainerName,
  StatsSchema,
} from './docker';
import { readJson, soft } from './http';

export type { DockerConfig };

// Docker id / name charset. Rejects `/`, `?`, `..` so a value can't rewrite the API path.
export const isContainerId = (v: unknown): v is string =>
  typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(v);

export const isLogTail = (v: unknown): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 10000;

export async function listContainers(
  config: DockerConfig,
  show: 'all' | 'running' = config.show ?? 'running',
): Promise<DockerPayload | { error: string }> {
  const base = dockerHost(config.roHost);
  if (!base) return { error: 'DOCKER_RO_HOST not configured' };

  return soft('Docker', async () => {
    const all = show === 'all';
    const res = await dockerFetch(base, `/containers/json?all=${all}`);
    if (!res.ok) return { error: `Docker API error: ${res.status}` };
    const raw = await readJson(res, 'Docker', ContainerListSchema);

    // Fetch per-container stats/inspect in parallel — serial awaits over dozens
    // of containers made the whole payload take seconds to load.
    const containers: DockerContainer[] = await Promise.all(
      raw.map(async (item) => {
        let cpuPercent: number | null = null;
        let exitCode: number | undefined;

        if (item.State === 'running') {
          try {
            const statsRes = await dockerFetch(base, `/containers/${item.Id}/stats?stream=false`, {
              signal: AbortSignal.timeout(2500),
            });
            if (statsRes.ok) {
              cpuPercent = calcCpuPercent(await readJson(statsRes, 'Docker', StatsSchema));
            }
          } catch {
            cpuPercent = null;
          }
        } else if (item.State === 'exited') {
          try {
            const inspectRes = await dockerFetch(base, `/containers/${item.Id}/json`, {
              signal: AbortSignal.timeout(2500),
            });
            if (inspectRes.ok) {
              const inspect = await readJson(inspectRes, 'Docker', InspectSchema);
              exitCode = inspect.State?.ExitCode ?? undefined;
            }
          } catch {
            exitCode = undefined;
          }
        }

        return {
          id: item.Id,
          name: normalizeContainerName(item.Names),
          image: item.Image,
          state:
            item.State === 'running' ? 'running' : item.State === 'exited' ? 'exited' : 'other',
          status: item.Status,
          cpuPercent,
          exitCode,
        } satisfies DockerContainer;
      }),
    );

    return { containers };
  });
}

export async function containerAction(
  config: DockerConfig,
  id: string,
  action: 'start' | 'stop' | 'restart',
): Promise<{ ok: true } | { error: string }> {
  const base = dockerHost(config.rwHost);
  if (!base) return { error: 'DOCKER_RW_HOST not configured' };

  try {
    const res = await dockerFetch(base, `/containers/${encodeURIComponent(id)}/${action}`, {
      method: 'POST',
    });
    if (!res.ok && res.status !== 304) {
      const text = await res.text().catch(() => '');
      return { error: `Docker ${action} failed: ${res.status} ${text}` };
    }
    return { ok: true };
  } catch (err) {
    return { error: err instanceof Error ? err.message : `Docker ${action} failed` };
  }
}

export async function containerLogs(
  config: DockerConfig,
  id: string,
  tail = 200,
): Promise<{ logs: string } | { error: string }> {
  const base = dockerHost(config.roHost);
  if (!base) return { error: 'DOCKER_RO_HOST not configured' };

  try {
    const res = await dockerFetch(
      base,
      `/containers/${encodeURIComponent(id)}/logs?stdout=true&stderr=true&tail=${tail}&timestamps=true`,
    );
    if (!res.ok) return { error: `Docker logs error: ${res.status}` };
    const buffer = await res.arrayBuffer();
    return { logs: demuxDockerLogs(buffer) };
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'Docker logs failed' };
  }
}
