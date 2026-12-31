<script lang="ts">
  import { tick } from 'svelte';
  import {
    Database,
    Download,
    Eye,
    EyeOff,
    LockKeyhole,
    ShieldCheck,
    Upload,
  } from '@lucide/svelte';
  import Modal from './Modal.svelte';

  // Restore errors outside the passphrase prompt surface to the page-level
  // error banner in the parent.
  let { error = $bindable() }: { error?: string | null } = $props();

  type Method = 'instance-key' | 'passphrase';

  let method = $state<Method>('instance-key');
  let passphrase = $state('');
  let showPassphrase = $state(false);

  function setMethod(next: Method) {
    method = next;
    showPassphrase = false;
  }
  let importing = $state(false);
  let exporting = $state(false);
  let exportedPath = $state<string | null>(null);
  let fileInput = $state<HTMLInputElement | null>(null);

  type RestorePrompt = { parsed: unknown; name: string };
  let restorePrompt = $state<RestorePrompt | null>(null);
  let restorePassphrase = $state('');
  let showRestorePassphrase = $state(false);
  let restoreError = $state<string | null>(null);
  let restoreInput = $state<HTMLInputElement | null>(null);

  function isPassphraseBackup(value: unknown): boolean {
    if (typeof value !== 'object' || value === null) return false;
    const backup = value as { version?: unknown; encryption?: unknown };
    if (backup.version !== 2 || typeof backup.encryption !== 'object' || backup.encryption === null) {
      return false;
    }
    return (backup.encryption as { method?: unknown }).method === 'passphrase';
  }

  async function exportBackup() {
    exporting = true;
    exportedPath = null;
    error = null;
    try {
      const payload = method === 'passphrase' ? { method, passphrase } : { method };
      const res = await fetch('/api/backup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const body = (await res.json().catch(() => ({}))) as { path?: string; error?: string };
      if (!res.ok || !body.path) throw new Error(body.error ?? 'Failed to write backup');
      exportedPath = body.path;
      if (method === 'passphrase') passphrase = '';
    } catch (err) {
      error = err instanceof Error ? err.message : 'Failed to write backup';
    } finally {
      exporting = false;
    }
  }

  async function restoreBackup(body: string, inPrompt: boolean): Promise<boolean> {
    importing = true;
    if (inPrompt) restoreError = null;
    else error = null;
    try {
      const res = await fetch('/api/restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(data.error ?? 'Failed to restore backup');
      }
      window.location.reload();
      return true;
    } catch (err) {
      const raw = err instanceof Error ? err.message : '';      
      const message = raw.startsWith('Invalid ') ? "This file doesn't look like a labby backup. Choose a backup file exported from labby." : raw || 'Failed to restore backup';
      if (inPrompt) restoreError = message;
      else error = message;
      return false;
    } finally {
      importing = false;
    }
  }

  async function onImportFile(e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    if (
      !confirm(
        "This replaces ALL services and your dashboard layout with the backup's contents. Continue?",
      )
    ) {
      return;
    }
    const text = await file.text();
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      // Not JSON: let the server reject it with its normal error.
    }
    if (isPassphraseBackup(parsed)) {
      restoreError = null;
      restorePassphrase = '';
      showRestorePassphrase = false;
      restorePrompt = { parsed, name: file.name };
      await tick();
      restoreInput?.focus();
      return;
    }
    await restoreBackup(text, false);
  }

  async function submitPassphraseRestore(e: Event) {
    e.preventDefault();
    if (!restorePrompt || importing) return;
    if (!restorePassphrase) {
      restoreError = 'Enter the backup passphrase.';
      return;
    }
    const body = JSON.stringify({ backup: restorePrompt.parsed, passphrase: restorePassphrase });
    if (await restoreBackup(body, true)) restorePrompt = null;
  }

  function closeRestorePrompt() {
    restorePrompt = null;
    restorePassphrase = '';
    restoreError = null;
    showRestorePassphrase = false;
  }
</script>

<section class="backup" aria-labelledby="backup-title">
  <div class="backup-head">
    <span class="settings-eyebrow"><Database size={13} /> Backup &amp; restore</span>
    <h2 id="backup-title">Move your setup</h2>
    <p class="settings-sub">
      Save everything — services, credentials, and your dashboard layout — to an encrypted backup
      file on this server, or restore from a previous one.
    </p>
  </div>
  <div class="backup-note">
    <ShieldCheck size={16} />
    <span>
      Backup files encrypt service credentials with AES-256-GCM and are written to
      <code>config/backups/</code> on this server — they never leave it.
    </span>
  </div>

  <fieldset class="backup-method">
    <legend>Backup encryption</legend>
    <label class="method-option" class:selected={method === 'instance-key'}>
      <input
        type="radio"
        name="backup-method"
        value="instance-key"
        checked={method === 'instance-key'}
        onchange={() => setMethod('instance-key')}
      />
      <span class="method-copy">
        <strong>Instance key</strong>
        <span>
          No passphrase to remember. Restore with the same <code>LABBY_MASTER_KEY</code> or
          <code>config/master.key</code> on this Labby.
        </span>
      </span>
    </label>
    <label class="method-option" class:selected={method === 'passphrase'}>
      <input
        type="radio"
        name="backup-method"
        value="passphrase"
        checked={method === 'passphrase'}
        onchange={() => setMethod('passphrase')}
      />
      <span class="method-copy">
        <strong>Passphrase</strong>
        <span>
          Restore on any Labby host with this passphrase. It is never stored — if you forget it,
          the backup can't be restored.
        </span>
      </span>
    </label>
  </fieldset>

  {#if method === 'passphrase'}
    <div class="passphrase-field">
      <label for="backup-passphrase">Backup passphrase</label>
      <div class="secret-input">
        <input
          id="backup-passphrase"
          type={showPassphrase ? 'text' : 'password'}
          autocomplete="new-password"
          placeholder="Choose a passphrase"
          bind:value={passphrase}
        />
        <button
          type="button"
          class="reveal"
          onclick={() => (showPassphrase = !showPassphrase)}
          aria-label={showPassphrase ? 'Hide backup passphrase' : 'Show backup passphrase'}
          title={showPassphrase ? 'Hide passphrase' : 'Show passphrase'}
        >
          {#if showPassphrase}<EyeOff size={15} />{:else}<Eye size={15} />{/if}
        </button>
      </div>
      <p class="backup-hint">You'll need this exact passphrase to restore the backup.</p>
    </div>
  {/if}

  <div class="backup-actions">
    <button
      type="button"
      class="btn-save"
      onclick={exportBackup}
      disabled={exporting || (method === 'passphrase' && !passphrase.trim())}
    >
      <Download size={16} /> {exporting ? 'Saving…' : 'Export backup'}
    </button>
    <button
      type="button"
      class="btn-cancel"
      onclick={() => fileInput?.click()}
      disabled={importing}
    >
      <Upload size={16} /> {importing ? 'Importing…' : 'Import backup'}
    </button>
    <input
      bind:this={fileInput}
      type="file"
      accept="application/json"
      style="display:none"
      onchange={onImportFile}
    />
  </div>
  {#if exportedPath}
    <p class="settings-sub">Saved to {exportedPath}</p>
  {/if}
</section>

{#if restorePrompt}
  <Modal
    title="Restore encrypted backup"
    meta={restorePrompt.name}
    onClose={closeRestorePrompt}
  >
    <form class="restore-form" onsubmit={submitPassphraseRestore}>
      <p class="restore-copy">
        <LockKeyhole size={15} />
        <span>
          This backup is encrypted with a passphrase. Enter the passphrase you chose when creating
          it — a wrong passphrase changes nothing.
        </span>
      </p>
      <div class="field">
        <label for="restore-passphrase">Backup passphrase</label>
        <div class="secret-input">
          <input
            bind:this={restoreInput}
            id="restore-passphrase"
            type={showRestorePassphrase ? 'text' : 'password'}
            autocomplete="off"
            placeholder="Enter the backup passphrase"
            bind:value={restorePassphrase}
            aria-invalid={restoreError ? true : undefined}
            aria-describedby={restoreError ? 'restore-error' : undefined}
          />
          <button
            type="button"
            class="reveal"
            onclick={() => (showRestorePassphrase = !showRestorePassphrase)}
            aria-label={showRestorePassphrase ? 'Hide backup passphrase' : 'Show backup passphrase'}
            title={showRestorePassphrase ? 'Hide passphrase' : 'Show passphrase'}
          >
            {#if showRestorePassphrase}<EyeOff size={15} />{:else}<Eye size={15} />{/if}
          </button>
        </div>
      </div>
      {#if restoreError}
        <p class="restore-error" id="restore-error" role="alert">{restoreError}</p>
      {/if}
      <div class="restore-actions">
        <button type="button" class="btn-cancel" onclick={closeRestorePrompt} disabled={importing}>
          Cancel
        </button>
        <button type="submit" class="btn-save" disabled={importing || !restorePassphrase}>
          {importing ? 'Restoring…' : 'Restore backup'}
        </button>
      </div>
    </form>
  </Modal>
{/if}

<style>
  .backup {
    margin-top: 36px;
    padding-top: 26px;
    border-top: 1px solid var(--glass-brd);
  }
  .backup-head h2 {
    font-size: 1.15rem;
    font-weight: 800;
    letter-spacing: -0.02em;
    line-height: 1.15;
    margin-top: 2px;
  }
  .backup-head .settings-sub {
    margin-top: 6px;
    margin-bottom: 16px;
  }
  .backup-note {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    max-width: 68ch;
    padding: 12px 14px;
    margin-bottom: 16px;
    border-radius: var(--radius-sm);
    background: var(--glass-2);
    border: 1px solid var(--glass-brd);
    color: var(--ink);
    font-size: 0.85rem;
    font-weight: 500;
    line-height: 1.45;
  }
  .backup-note :global(svg) {
    flex: none;
    margin-top: 1px;
    color: var(--accent-ink);
  }
  .backup-note code,
  .method-copy code {
    font-family: ui-monospace, monospace;
    font-size: 0.82em;
  }
  .backup-method {
    border: none;
    padding: 0;
    margin: 0 0 16px;
    display: flex;
    flex-direction: column;
    gap: 8px;
    max-width: 68ch;
  }
  .backup-method legend {
    padding: 0;
    margin-bottom: 7px;
    font-size: 0.84rem;
    font-weight: 700;
    color: var(--ink);
  }
  .method-option {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    padding: 11px 13px;
    border-radius: var(--radius-sm);
    border: 1px solid var(--glass-brd);
    background: transparent;
    cursor: pointer;
    transition:
      background 0.15s var(--ease),
      border-color 0.15s var(--ease);
  }
  .method-option:hover {
    background: var(--glass-2);
  }
  .method-option.selected {
    background: var(--glass-2);
    border-color: var(--accent);
  }
  .method-option input[type='radio'] {
    flex: none;
    width: 16px;
    height: 16px;
    margin: 2px 0 0;
    accent-color: var(--accent);
    cursor: pointer;
  }
  .method-copy {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }
  .method-copy strong {
    font-size: 0.88rem;
    font-weight: 700;
    color: var(--ink);
  }
  .method-copy > span {
    font-size: 0.82rem;
    line-height: 1.4;
    color: var(--ink-dim);
    font-weight: 500;
  }
  .passphrase-field {
    display: flex;
    flex-direction: column;
    gap: 5px;
    max-width: 420px;
    margin-bottom: 16px;
  }
  .passphrase-field label,
  .restore-form label {
    font-size: 0.84rem;
    font-weight: 600;
    color: var(--ink);
  }
  .secret-input {
    position: relative;
    display: flex;
  }
  .secret-input input {
    width: 100%;
    box-sizing: border-box;
    font-family: inherit;
    font-size: 16px;
    background: var(--glass-2);
    border: 1px solid var(--glass-brd);
    border-radius: var(--radius-sm);
    padding: 10px 42px 10px 12px;
    color: var(--ink);
  }
  .secret-input input[aria-invalid='true'] {
    border-color: var(--down);
  }
  .reveal {
    position: absolute;
    right: 4px;
    top: 50%;
    transform: translateY(-50%);
    width: 32px;
    height: 32px;
    display: grid;
    place-items: center;
    border: none;
    background: transparent;
    color: var(--ink-faint);
    cursor: pointer;
  }
  .backup-hint {
    font-size: 0.78rem;
    color: var(--ink-dim);
    font-weight: 500;
    line-height: 1.4;
  }
  .backup-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
  }
  .backup-actions button {
    display: inline-flex;
    align-items: center;
    gap: 8px;
  }

  /* shared with the settings bar heading (see Settings.svelte) */
  .settings-eyebrow {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 0.72rem;
    font-weight: 700;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--accent-ink);
    margin-bottom: 6px;
  }
  .settings-sub {
    color: var(--ink-dim);
    font-size: 0.9rem;
    font-weight: 500;
    margin-top: 6px;
    max-width: 56ch;
  }

  .restore-form {
    display: flex;
    flex-direction: column;
    gap: 14px;
    padding-top: 10px;
  }
  .restore-copy {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    margin: 0;
    font-size: 0.88rem;
    line-height: 1.45;
    color: var(--ink-dim);
    font-weight: 500;
  }
  .restore-copy :global(svg) {
    flex: none;
    margin-top: 2px;
    color: var(--accent-ink);
  }
  .field {
    display: flex;
    flex-direction: column;
    gap: 5px;
  }
  .restore-error {
    margin: 0;
    padding: 10px 12px;
    border: 1px solid var(--down);
    border-radius: var(--radius-sm);
    color: var(--down);
    font-size: 0.85rem;
    font-weight: 600;
    line-height: 1.4;
  }
  .restore-actions {
    display: flex;
    justify-content: flex-end;
    gap: 10px;
    flex-wrap: wrap;
  }
</style>
