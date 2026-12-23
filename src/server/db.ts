import { Database } from 'bun:sqlite';
import path from 'node:path';
import {
  checkStoredSecrets,
  decryptConfig,
  encryptConfig,
  encryptExistingIntegrationSecrets,
} from './secrets';

export const DB_PATH = process.env.LABBY_DB_PATH ?? path.join(process.cwd(), 'config', 'labby.db');

export const db = new Database(DB_PATH, { create: true });

const DEFAULT_DASHBOARD = JSON.stringify({
  title: 'Labby',
  theme: { default: 'system' },
  pages: [
    {
      name: 'Overview',
      columns: [
        {
          size: 'small',
          widgets: [
            {
              type: 'monitor',
              title: 'Core',
              integrationId: 1,
              style: 'compact',
            },
          ],
        },
        {
          size: 'full',
          widgets: [
            { type: 'docker', title: 'Containers', integrationId: 2 },
            {
              type: 'monitor',
              title: 'Launcher',
              integrationId: 3,
              variant: 'tiles',
            },
          ],
        },
      ],
    },
  ],
});

const SEED_MONITOR_CORE = JSON.stringify({
  sites: [
    {
      title: 'AdGuard',
      url: 'https://adguard.example.com',
      checkUrl: 'http://adguardhome:3000',
      icon: 'di:adguard-home',
      okCodes: [200, 301, 302, 401, 403],
    },
    {
      title: 'qBittorrent',
      url: 'https://qb.example.com',
      checkUrl: 'http://qbittorrent:8080',
      icon: 'di:qbittorrent',
      okCodes: [200, 301, 302, 401, 403],
    },
    {
      title: 'Jellyfin',
      url: 'https://jellyfin.example.com',
      checkUrl: 'http://jellyfin:8096/health',
      icon: 'di:jellyfin',
    },
  ],
});

const SEED_MONITOR_LAUNCHER = JSON.stringify({
  sites: [
    {
      title: 'Jellyfin',
      url: 'https://jellyfin.example.com',
      checkUrl: 'http://jellyfin:8096/health',
      icon: 'di:jellyfin',
    },
  ],
});

const SEED_DOCKER = JSON.stringify({ roHost: '', rwHost: '', show: 'running' });

// --- Migrations System ---
type Migration = { version: number; name: string; up?: string; run?: () => void };

const migrations: Migration[] = [
  {
    version: 1,
    name: 'initial_settings_table',
    up: `
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT
      );
    `,
  },
  {
    version: 2,
    name: 'seed_dashboard',
    up: `
      INSERT INTO settings (key, value)
      VALUES ('dashboard', json('${DEFAULT_DASHBOARD}'))
      ON CONFLICT(key) DO NOTHING;
    `,
  },
  {
    version: 3,
    name: 'integrations_table',
    up: `
      CREATE TABLE IF NOT EXISTS integrations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE,
        type TEXT NOT NULL,
        config TEXT NOT NULL DEFAULT '{}',
        enabled INTEGER NOT NULL DEFAULT 1,
        refresh_seconds INTEGER
      );
    `,
  },
  {
    version: 4,
    name: 'seed_default_dashboard',
    up: `
      INSERT OR IGNORE INTO integrations (id, name, type, config, enabled, refresh_seconds) VALUES
        (1, 'Core Monitor', 'monitor', json('${SEED_MONITOR_CORE}'), 1, 30),
        (2, 'Docker', 'docker', json('${SEED_DOCKER}'), 1, 10),
        (3, 'Launcher', 'monitor', json('${SEED_MONITOR_LAUNCHER}'), 1, 30);

      INSERT INTO settings (key, value)
      VALUES ('dashboard', json('${DEFAULT_DASHBOARD}'))
      ON CONFLICT(key) DO UPDATE SET value = excluded.value;
    `,
  },
  {
    version: 5,
    name: 'integration_position',
    up: `
      ALTER TABLE integrations ADD COLUMN position INTEGER;
      UPDATE integrations SET position = id WHERE position IS NULL;
    `,
  },
  {
    version: 6,
    name: 'encrypt_integration_secrets',
    // Rows written before this version hold plaintext secrets in their config
    // JSON; rewrite them encrypted on the first startup after updating.
    run: () => {
      encryptExistingIntegrationSecrets(db);
    },
  },
  {
    version: 7,
    name: 'rename_reelward_to_rawkoon',
    // The integration type was renamed without migrating stored rows. Under the
    // unknown old type they were never polled, and v6 could not tell which of
    // their fields are secret, so encrypt them once the type is known again.
    run: () => {
      db.query("UPDATE integrations SET type = 'rawkoon' WHERE type = 'reelward'").run();
      encryptExistingIntegrationSecrets(db);
    },
  },
  {
    version: 8,
    name: 'integration_mobile_position',
    // NULL means "follow the desktop order" on phones, so existing installs
    // keep their current phone order with no data rewrite and no manual step.
    // A custom mobile order assigns a rank to every row; rows created later
    // stay NULL and append after the custom ranks (see reorderMobileIntegrations).
    up: `
      ALTER TABLE integrations ADD COLUMN mobile_position INTEGER;
    `,
  },
];

export function runMigrations() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS _migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  const appliedRows = db.query('SELECT version FROM _migrations').all() as { version: number }[];
  const appliedMigrations = new Set(appliedRows.map((m) => m.version));

  const transaction = db.transaction(() => {
    for (const migration of migrations) {
      if (!appliedMigrations.has(migration.version)) {
        console.log(`Running migration: ${migration.version}_${migration.name}`);
        if (migration.up) db.exec(migration.up);
        if (migration.run) migration.run();
        db.query('INSERT INTO _migrations (version, name) VALUES ($version, $name)').run({
          $version: migration.version,
          $name: migration.name,
        });
      }
    }
  });

  transaction();
}

// Before migrations: they can generate a master key, which would hide a lost one.
checkStoredSecrets(db);

// Run migrations immediately on module load to ensure schema is ready
runMigrations();
// --- End Migrations System ---

export function getSetting(key: string): string | null {
  const query = db.query('SELECT value FROM settings WHERE key = $key');
  const row = query.get({ $key: key }) as { value: string } | null;
  return row ? row.value : null;
}

export function setSetting(key: string, value: string) {
  const query = db.query(
    'INSERT INTO settings (key, value) VALUES ($key, $val) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
  );
  query.run({ $key: key, $val: value });
}

export function deleteSetting(key: string) {
  db.query('DELETE FROM settings WHERE key = $key').run({ $key: key });
}

// --- Integrations CRUD ---

export type IntegrationRow = {
  id: number;
  name: string;
  type: string;
  config: Record<string, unknown>;
  enabled: boolean;
  refreshSeconds: number | null;
  position: number;
  /** Phone-only rank; null = follow the desktop order. */
  mobilePosition: number | null;
};

/** Caller input for create/update: ordering fields are server-owned. */
export type IntegrationInput = Omit<IntegrationRow, 'id' | 'position' | 'mobilePosition'> & {
  mobilePosition?: number | null;
};

type Raw = {
  id: number;
  name: string;
  type: string;
  config: string;
  enabled: number;
  refresh_seconds: number | null;
  position: number | null;
  mobile_position: number | null;
};
const toRow = (r: Raw): IntegrationRow => ({
  id: r.id,
  name: r.name,
  type: r.type,
  config: decryptConfig(r.type, JSON.parse(r.config)),
  enabled: !!r.enabled,
  refreshSeconds: r.refresh_seconds,
  position: r.position ?? r.id,
  mobilePosition: r.mobile_position ?? null,
});

export function listIntegrations(): IntegrationRow[] {
  return (db.query('SELECT * FROM integrations ORDER BY position, id').all() as Raw[]).map(toRow);
}

export function getIntegration(id: number): IntegrationRow | null {
  const r = db.query('SELECT * FROM integrations WHERE id = $id').get({ $id: id }) as Raw | null;
  return r ? toRow(r) : null;
}

export function createIntegration(input: IntegrationInput): IntegrationRow {
  const nextPos = (
    db.query('SELECT COALESCE(MAX(position), 0) + 1 AS p FROM integrations').get() as { p: number }
  ).p;
  const info = db
    .query(
      'INSERT INTO integrations (name, type, config, enabled, refresh_seconds, position, mobile_position) VALUES ($name,$type,$config,$enabled,$rs,$pos,$mpos)',
    )
    .run({
      $name: input.name,
      $type: input.type,
      $config: JSON.stringify(encryptConfig(input.type, input.config)),
      $enabled: input.enabled ? 1 : 0,
      $rs: input.refreshSeconds,
      $pos: nextPos,
      // New rows append at the end of both orders: a custom mobile order
      // keeps its ranks, inherited rows fall after them (see order.ts).
      $mpos: input.mobilePosition ?? null,
    });
  return getIntegration(Number(info.lastInsertRowid)) as IntegrationRow;
}

export function updateIntegration(id: number, input: IntegrationInput): IntegrationRow | null {
  db.query(
    'UPDATE integrations SET name=$name, type=$type, config=$config, enabled=$enabled, refresh_seconds=$rs WHERE id=$id',
  ).run({
    $id: id,
    $name: input.name,
    $type: input.type,
    $config: JSON.stringify(encryptConfig(input.type, input.config)),
    $enabled: input.enabled ? 1 : 0,
    $rs: input.refreshSeconds,
  });
  return getIntegration(id);
}

export function deleteIntegration(id: number): void {
  db.query('DELETE FROM integrations WHERE id = $id').run({ $id: id });
}

export function reorderIntegrations(orderedIds: number[]): void {
  const tx = db.transaction((ids: number[]) => {
    // Reposition the whole set, not just the ids passed: any row omitted from a
    // partial reorder would otherwise keep its old position and collide with the
    // new 0-based values, making list order non-deterministic. Honor the given
    // order first, then append the rest by their current order.
    const all = (
      db.query('SELECT id FROM integrations ORDER BY position, id').all() as { id: number }[]
    ).map((r) => r.id);
    const known = new Set(all);
    const seen = new Set<number>();
    const full: number[] = [];
    for (const id of ids)
      if (known.has(id) && !seen.has(id)) {
        seen.add(id);
        full.push(id);
      }
    for (const id of all) if (!seen.has(id)) full.push(id);
    const stmt = db.query('UPDATE integrations SET position = $pos WHERE id = $id');
    full.forEach((id, idx) => {
      stmt.run({ $id: id, $pos: idx });
    });
  });
  tx(orderedIds);
}

/**
 * Effective phone order: custom mobile ranks first (rank, then desktop
 * position), then rows still following desktop (desktop position). Mirrors
 * resolveMobileOrder in src/web/src/lib/order.ts — keep both in sync.
 */
export function effectiveMobileRows(rows: readonly IntegrationRow[]): IntegrationRow[] {
  const custom = rows.filter((r) => r.mobilePosition !== null);
  const inherited = rows.filter((r) => r.mobilePosition === null);
  custom.sort(
    (a, b) =>
      (a.mobilePosition ?? 0) - (b.mobilePosition ?? 0) || a.position - b.position || a.id - b.id,
  );
  inherited.sort((a, b) => a.position - b.position || a.id - b.id);
  return [...custom, ...inherited];
}

export function reorderMobileIntegrations(orderedIds: number[]): void {
  const tx = db.transaction((ids: number[]) => {
    // Same completeness rule as reorderIntegrations: honor the given order,
    // then append the rest in their current effective mobile order, and
    // renumber every row so a deleted row's rank gap closes on the next save.
    // Desktop `position` is never touched here.
    const current = effectiveMobileRows(listIntegrations()).map((r) => r.id);
    const known = new Set(current);
    const seen = new Set<number>();
    const full: number[] = [];
    for (const id of ids)
      if (known.has(id) && !seen.has(id)) {
        seen.add(id);
        full.push(id);
      }
    for (const id of current) if (!seen.has(id)) full.push(id);
    const stmt = db.query('UPDATE integrations SET mobile_position = $pos WHERE id = $id');
    full.forEach((id, idx) => {
      stmt.run({ $id: id, $pos: idx });
    });
  });
  tx(orderedIds);
}

/** "Use desktop order": drop every custom mobile rank. */
export function clearMobileOrder(): void {
  db.query('UPDATE integrations SET mobile_position = NULL').run();
}

export function replaceAllIntegrations(
  rows: Array<
    Omit<IntegrationRow, 'position' | 'mobilePosition'> & {
      position?: number;
      mobilePosition?: number | null;
    }
  >,
): void {
  type RowIn = Omit<IntegrationRow, 'position' | 'mobilePosition'> & {
    position?: number;
    mobilePosition?: number | null;
  };
  const tx = db.transaction((list: RowIn[]) => {
    db.query('DELETE FROM integrations').run();
    const stmt = db.query(
      'INSERT INTO integrations (id, name, type, config, enabled, refresh_seconds, position, mobile_position) VALUES ($id,$name,$type,$config,$enabled,$rs,$pos,$mpos)',
    );
    for (const r of list) {
      stmt.run({
        $id: r.id,
        $name: r.name,
        $type: r.type,
        $config: JSON.stringify(encryptConfig(r.type, r.config)),
        $enabled: r.enabled ? 1 : 0,
        $rs: r.refreshSeconds,
        $pos: r.position ?? r.id,
        $mpos: r.mobilePosition ?? null,
      });
    }
  });
  tx(rows);
}
