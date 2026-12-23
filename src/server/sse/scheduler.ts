import { getIntegration, listIntegrations } from '../db';
import { INTEGRATIONS, type IntegrationType } from '../integrations/registry';
import { hub } from './hub';

// setInterval takes a signed 32-bit delay in ms; a longer one overflows and
// fires every millisecond instead.
const MAX_TIMER_MS = 2 ** 31 - 1;
export const MAX_REFRESH_SECONDS = Math.floor(MAX_TIMER_MS / 1000);

const timers = new Map<number, ReturnType<typeof setInterval>>();

// Single-flight guard: integration id -> the run currently in flight. A fetch
// slower than its interval must skip the tick instead of stacking a concurrent
// request for the same integration.
const running = new Map<number, Promise<void>>();

// Ids whose in-flight fetch started before an action or a config change. Its
// result is already out of date, so it is dropped and the fetch runs once more.
const rerun = new Set<number>();

function clearTimers(): void {
  for (const timer of timers.values()) clearInterval(timer);
  timers.clear();
}

async function fetchAndPublish(id: number): Promise<void> {
  const row = getIntegration(id);
  if (!row) return;
  if (!row.enabled) return;
  const def = INTEGRATIONS[row.type as IntegrationType];
  if (!def) {
    hub.publish(`int:${id}`, { error: `Unknown integration type: ${row.type}` });
    return;
  }
  let data: unknown;
  try {
    data = await def.fetch(row.config);
  } catch (err) {
    data = { error: err instanceof Error ? err.message : String(err) };
  }
  if (rerun.has(id)) return;
  // fetch returns a ChannelPayload-compatible shape (or {error}); the cast bridges the registry's unknown return type.
  hub.publish(`int:${id}`, data as Parameters<typeof hub.publish>[1]);
}

async function runUntilFresh(id: number): Promise<void> {
  try {
    do {
      rerun.delete(id);
      await fetchAndPublish(id);
    } while (rerun.has(id));
  } finally {
    // A failing run must never leave the id marked as running.
    running.delete(id);
    rerun.delete(id);
  }
}

// Interval ticks: skipped while a run is in flight.
function runIntegration(id: number): Promise<void> {
  const inFlight = running.get(id);
  if (inFlight) return inFlight;
  const run = runUntilFresh(id);
  running.set(id, run);
  return run;
}

// Actions and config changes: a run already in flight may have read the old
// state, so ask for one more. Requests made during the same run share it.
function runFresh(id: number): Promise<void> {
  if (running.has(id)) rerun.add(id);
  return runIntegration(id);
}

export function startScheduler(): void {
  clearTimers();
  const rows = listIntegrations();
  for (const row of rows) {
    if (!row.enabled) continue;
    const def = INTEGRATIONS[row.type as IntegrationType];
    if (!def) continue;
    const seconds = row.refreshSeconds ?? def.defaultRefreshSeconds;
    const logFailure = (err: unknown) => console.error(`[scheduler] int:${row.id} failed:`, err);
    void runFresh(row.id).catch(logFailure);
    const tick = () => void runIntegration(row.id).catch(logFailure);
    timers.set(row.id, setInterval(tick, Math.min(seconds * 1000, MAX_TIMER_MS)));
  }
}

/**
 * Every enabled integration has its timer. A restart of the scheduler that
 * failed halfway leaves them all cleared, and the board silently stops updating.
 */
export function schedulerRunning(): boolean {
  try {
    return listIntegrations().every(
      (row) => !row.enabled || !INTEGRATIONS[row.type as IntegrationType] || timers.has(row.id),
    );
  } catch {
    return false;
  }
}

export async function refreshIntegration(id: number): Promise<void> {
  try {
    await runFresh(id);
  } catch (err) {
    console.error(`[scheduler] int:${id} refresh failed:`, err);
  }
}

export function initScheduler(): void {
  startScheduler();
}
