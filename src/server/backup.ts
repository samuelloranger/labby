import { randomBytes, scryptSync } from 'node:crypto';
import { z } from 'zod';
import { DashboardSchema } from './config/schema';
import type { IntegrationRow } from './db';
import { INTEGRATIONS, type IntegrationType } from './integrations/registry';
import {
  decryptWithKey,
  ENC_PREFIX,
  encryptConfigWithKey,
  encryptWithKey,
  getExistingMasterKey,
  getMasterKey,
} from './secrets';
import { MAX_REFRESH_SECONDS } from './sse/scheduler';

// Backups hold every integration's configuration. Secret fields are encrypted
// with AES-256-GCM under either the instance key (same master key as the DB) or
// a key derived from a user passphrase with scrypt. The backup records its
// method so restore can ask for a passphrase; version 1 files stay plaintext
// and keep restoring.

export type BackupMethod = 'instance-key' | 'passphrase';

const SALT_BYTES = 16;
const KEY_CHECK_PLAINTEXT = 'labby-backup-v2';

// Backup KDF parameters are stored per file so old v2 backups keep restoring
// after the creation cost is raised. Validation bounds untrusted files to a
// sane memory/work budget (default N=2^17, r=8, p=1 is ~128 MiB).
const SCRYPT_DEFAULT_KDF = { name: 'scrypt', N: 131072, r: 8, p: 1 } as const;
const SCRYPT_MIN_N = 2 ** 14;
const SCRYPT_MAX_N = 2 ** 20;
const SCRYPT_MAX_R = 16;
const SCRYPT_MAX_P = 4;
const SCRYPT_MAX_MEMORY_COST = 2 ** 21; // N * r
const SCRYPT_MAX_WORK_COST = 2 ** 22; // N * r * p

const isPowerOfTwo = (value: number) => Number.isInteger(value) && (value & (value - 1)) === 0;

const ScryptKdfSchema = z
  .object({
    name: z.literal('scrypt'),
    N: z
      .number()
      .int()
      .min(SCRYPT_MIN_N)
      .max(SCRYPT_MAX_N)
      .refine(isPowerOfTwo, 'KDF N must be a power of two'),
    r: z.number().int().min(1).max(SCRYPT_MAX_R),
    p: z.number().int().min(1).max(SCRYPT_MAX_P),
  })
  .refine((kdf) => kdf.N < 2 ** (16 * kdf.r), 'KDF N is too large for the block size')
  .refine(
    (kdf) => kdf.N * kdf.r <= SCRYPT_MAX_MEMORY_COST,
    'KDF memory cost exceeds the supported range',
  )
  .refine(
    (kdf) => kdf.N * kdf.r * kdf.p <= SCRYPT_MAX_WORK_COST,
    'KDF work cost exceeds the supported range',
  );

export type ScryptKdf = z.infer<typeof ScryptKdfSchema>;

const KeyCheckSchema = z.string().startsWith(ENC_PREFIX);
const SaltSchema = z.string().refine((value) => {
  try {
    return Buffer.from(value, 'base64url').length === SALT_BYTES;
  } catch {
    return false;
  }
}, 'Invalid backup salt');

const BackupEncryptionSchema = z.discriminatedUnion('method', [
  z.object({
    method: z.literal('instance-key'),
    keyCheck: KeyCheckSchema,
  }),
  z.object({
    method: z.literal('passphrase'),
    kdf: ScryptKdfSchema,
    salt: SaltSchema,
    keyCheck: KeyCheckSchema,
  }),
]);

export type BackupEncryption = z.infer<typeof BackupEncryptionSchema>;

export const BackupRequestSchema = z.object({
  method: z.enum(['instance-key', 'passphrase']).optional(),
  passphrase: z.string().optional(),
});

const IntegrationBackupRowSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  // Reject unknown types so a corrupt/hand-edited backup can't write rows
  // the scheduler and UI will silently drop.
  // Backups taken before the reelward -> rawkoon rename carry the old name.
  type: z.preprocess(
    (v) => (v === 'reelward' ? 'rawkoon' : v),
    z.enum(Object.keys(INTEGRATIONS) as [IntegrationType, ...IntegrationType[]]),
  ),
  config: z.record(z.string(), z.unknown()),
  enabled: z.boolean(),
  // Older versions stored any integer: restore an unusable value as the type default.
  refreshSeconds: z
    .number()
    .int()
    .nullable()
    .transform((v) => (v !== null && (v < 1 || v > MAX_REFRESH_SECONDS) ? null : v)),
  position: z.number().int().optional(),
  // Backups from before the mobile order existed carry no field: those
  // installs restore to "follow desktop" on phones, as they were.
  mobilePosition: z.number().int().nullable().optional(),
});

const BackupV1Schema = z.object({
  version: z.literal(1),
  exportedAt: z.string().optional(),
  // Export emits null when the dashboard row is missing/corrupt; accept it back.
  dashboard: DashboardSchema.nullable(),
  integrations: z.array(IntegrationBackupRowSchema),
});

const BackupV2Schema = z.object({
  version: z.literal(2),
  exportedAt: z.string().optional(),
  encryption: BackupEncryptionSchema,
  dashboard: DashboardSchema.nullable(),
  integrations: z.array(IntegrationBackupRowSchema),
});

export const RestoreSchema = z.discriminatedUnion('version', [BackupV1Schema, BackupV2Schema]);

export type RestorePayload = z.infer<typeof RestoreSchema>;
export type RestoreIntegration = z.infer<typeof IntegrationBackupRowSchema>;

export type RestoreResult =
  | {
      ok: true;
      dashboard: RestorePayload['dashboard'];
      integrations: RestoreIntegration[];
      method: BackupMethod | 'plaintext';
    }
  | { ok: false; error: string; code: string };

export type BackupPayload = {
  version: 2;
  exportedAt: string;
  encryption: BackupEncryption;
  dashboard: unknown;
  integrations: IntegrationRow[];
};

function derivePassphraseKey(passphrase: string, salt: Buffer, kdf: ScryptKdf): Buffer {
  return scryptSync(passphrase, salt, 32, {
    N: kdf.N,
    r: kdf.r,
    p: kdf.p,
    // OpenSSL checks maxmem against ~2x the working memory; the schema bounds
    // N * r so this cap stays finite.
    maxmem: 256 * kdf.N * kdf.r,
  });
}

function hasKeyCheck(key: Buffer, encryption: BackupEncryption): boolean {
  return decryptWithKey(key, encryption.keyCheck) === KEY_CHECK_PLAINTEXT;
}

/**
 * Decrypt the secret fields of one integration config from a v2 backup.
 * Every non-empty secret must be encrypted under the backup key; refusal is
 * strict so a damaged or hand-edited file cannot write partial credentials.
 */
function decryptBackupConfig(
  type: string,
  config: Record<string, unknown>,
  key: Buffer,
): { ok: true; config: Record<string, unknown> } | { ok: false; error: string; code: string } {
  const def = INTEGRATIONS[type as IntegrationType];
  if (!def)
    return {
      ok: false,
      error: 'Backup contains an unknown integration type',
      code: 'invalid_backup',
    };
  let out = config;
  for (const field of def.fields) {
    if (!field.secret) continue;
    const value = config[field.key];
    if (typeof value !== 'string' || value === '') continue;
    if (!value.startsWith(ENC_PREFIX)) {
      return {
        ok: false,
        error: 'Backup is malformed: it contains an unencrypted credential and was not restored.',
        code: 'malformed_backup',
      };
    }
    const plaintext = decryptWithKey(key, value);
    if (plaintext === value) {
      return {
        ok: false,
        error: 'The backup could not be decrypted — the file may be corrupted.',
        code: 'decrypt_failed',
      };
    }
    if (out === config) out = { ...config };
    out[field.key] = plaintext;
  }
  return { ok: true, config: out };
}

export function buildBackup(args: {
  dashboard: unknown;
  integrations: IntegrationRow[];
  exportedAt: string;
  method: BackupMethod;
  passphrase?: string;
}): { ok: true; payload: BackupPayload } | { ok: false; error: string; code: string } {
  const { dashboard, integrations, exportedAt, method, passphrase } = args;
  let key: Buffer | null;
  let encryption: BackupEncryption;
  if (method === 'passphrase') {
    if (typeof passphrase !== 'string' || passphrase.trim() === '') {
      return {
        ok: false,
        error: 'Enter a passphrase to encrypt this backup.',
        code: 'missing_passphrase',
      };
    }
    const salt = randomBytes(SALT_BYTES);
    const kdf = { ...SCRYPT_DEFAULT_KDF };
    key = derivePassphraseKey(passphrase, salt, kdf);
    encryption = {
      method: 'passphrase',
      kdf,
      salt: salt.toString('base64url'),
      keyCheck: encryptWithKey(key, KEY_CHECK_PLAINTEXT),
    };
  } else {
    key = getMasterKey();
    if (!key) {
      return {
        ok: false,
        error:
          'Cannot create an encrypted backup: no instance key is available. Check that config/ is writable or set LABBY_MASTER_KEY.',
        code: 'missing_instance_key',
      };
    }
    encryption = {
      method: 'instance-key',
      keyCheck: encryptWithKey(key, KEY_CHECK_PLAINTEXT),
    };
  }

  const payload: BackupPayload = {
    version: 2,
    exportedAt,
    encryption,
    dashboard,
    integrations: integrations.map((row) => ({
      ...row,
      config: encryptConfigWithKey(row.type, row.config, key as Buffer),
    })),
  };
  return { ok: true, payload };
}

export function unwrapRestoreBody(
  body: unknown,
): { ok: true; backup: unknown; passphrase?: string } | { ok: false; error: string } {
  if (typeof body === 'object' && body !== null && 'backup' in body && !('version' in body)) {
    const wrapper = body as { backup: unknown; passphrase?: unknown };
    if (wrapper.passphrase !== undefined && typeof wrapper.passphrase !== 'string') {
      return { ok: false, error: 'Invalid passphrase' };
    }
    return wrapper.passphrase === undefined
      ? { ok: true, backup: wrapper.backup }
      : { ok: true, backup: wrapper.backup, passphrase: wrapper.passphrase };
  }
  return { ok: true, backup: body };
}

export function decryptBackup(payload: RestorePayload, passphrase?: string): RestoreResult {
  if (payload.version === 1) {
    return {
      ok: true,
      dashboard: payload.dashboard,
      integrations: payload.integrations,
      method: 'plaintext',
    };
  }

  const { encryption } = payload;
  let key: Buffer | null;
  if (encryption.method === 'passphrase') {
    if (typeof passphrase !== 'string' || passphrase === '') {
      return {
        ok: false,
        error: 'This backup is encrypted with a passphrase. Enter the passphrase to restore it.',
        code: 'passphrase_required',
      };
    }
    key = derivePassphraseKey(
      passphrase,
      Buffer.from(encryption.salt, 'base64url'),
      encryption.kdf,
    );
    if (!hasKeyCheck(key, encryption)) {
      return {
        ok: false,
        error: 'Incorrect passphrase — the backup was not restored.',
        code: 'invalid_passphrase',
      };
    }
  } else {
    key = getExistingMasterKey();
    if (!key) {
      return {
        ok: false,
        error:
          'This backup needs the instance key it was created with. Set the same LABBY_MASTER_KEY or restore config/master.key and try again.',
        code: 'instance_key_missing',
      };
    }
    if (!hasKeyCheck(key, encryption)) {
      return {
        ok: false,
        error:
          'The instance key does not match this backup. Restore it with the same LABBY_MASTER_KEY or config/master.key that created it.',
        code: 'invalid_instance_key',
      };
    }
  }

  const integrations: RestoreIntegration[] = [];
  for (const row of payload.integrations) {
    const decrypted = decryptBackupConfig(row.type, row.config, key);
    if (!decrypted.ok) return decrypted;
    integrations.push({ ...row, config: decrypted.config });
  }
  return {
    ok: true,
    dashboard: payload.dashboard,
    integrations,
    method: encryption.method,
  };
}
