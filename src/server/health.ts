import { getConfigState } from './config/loader';
import { db } from './db';
import { readShell } from './shell';
import { schedulerRunning } from './sse/scheduler';

type Check = 'database' | 'web' | 'scheduler';

/**
 * Write a row, then roll it back. Reading is not enough: with wrong ownership
 * on config/ the database still opens and reads, and every save fails.
 */
export function databaseWritable(database = db): boolean {
  try {
    database.exec('BEGIN IMMEDIATE');
  } catch (err) {
    // Another process holds the write lock (a backup): busy, not broken.
    return (err as { code?: string }).code === 'SQLITE_BUSY';
  }
  try {
    database.exec("INSERT OR REPLACE INTO settings (key, value) VALUES ('healthcheck', '1')");
    return true;
  } catch {
    return false;
  } finally {
    // SQLite may already have rolled back on its own after a failed write.
    if (database.inTransaction) database.exec('ROLLBACK');
  }
}

let lastFailure = '';

/**
 * Can Labby itself do its job? A service it monitors being down is not a
 * failure here: showing that is the job. An invalid dashboard config is
 * reported but stays healthy, since the server keeps running by design.
 */
export async function readHealth() {
  const checks: Record<Check, boolean> = {
    database: databaseWritable(),
    web: (await readShell()) !== null,
    scheduler: schedulerRunning(),
  };
  const failed = Object.entries(checks)
    .filter(([, ok]) => !ok)
    .map(([name]) => name)
    .join(', ');
  // Log changes only: this runs every 30 seconds.
  if (failed !== lastFailure) {
    if (failed) console.error(`Health check failing: ${failed}`);
    else console.log('Health check recovered');
    lastFailure = failed;
  }
  return { ok: failed === '', checks, config: getConfigState().ok };
}
