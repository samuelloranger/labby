<script lang="ts">
  import { RefreshCw } from '@lucide/svelte';
  import { retryIntegration } from '$lib/stores';

  let {
    error,
    integrationId,
    title,
  }: { error: string; integrationId: number; title: string } = $props();

  let retrying = $state(false);

  async function retry() {
    if (retrying) return;
    retrying = true;
    try {
      await retryIntegration(integrationId);
    } finally {
      retrying = false;
    }
  }
</script>

<div class="stale-notice" role="alert">
  <span class="dot down" aria-hidden="true"></span>
  <span class="stale-copy">
    <span class="stale-error">{error}</span>
    <span class="stale-hint">Stale · showing last known data</span>
  </span>
  <button
    type="button"
    class="stale-retry"
    onclick={retry}
    disabled={retrying}
    aria-label={retrying ? `Retrying ${title}` : `Retry ${title}`}
  >
    <RefreshCw size={13} aria-hidden="true" />
    {retrying ? 'Retrying…' : 'Retry'}
  </button>
</div>

<style>
  .stale-notice {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 4px 8px;
    margin-bottom: 12px;
    padding: 8px 10px;
    border: 1px solid var(--glass-brd);
    border-radius: var(--radius-sm);
    background: var(--surface);
    color: var(--ink);
    font-size: 0.78rem;
    line-height: 1.35;
    text-align: left;
  }
  .stale-copy {
    flex: 1 1 140px;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .stale-error {
    display: block;
    color: var(--down);
    font-weight: 700;
  }
  .stale-hint {
    display: block;
    color: var(--ink-dim);
    font-weight: 600;
  }
  .stale-retry {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    flex: 0 0 auto;
    min-height: 26px;
    padding: 4px 10px;
    border: 1px solid var(--glass-brd);
    border-radius: var(--pill);
    background: var(--surface-2);
    color: var(--ink);
    font: inherit;
    font-size: 0.74rem;
    font-weight: 700;
    cursor: pointer;
    transition:
      background 0.15s var(--ease),
      color 0.15s var(--ease);
  }
  .stale-retry:hover:not(:disabled) {
    background: var(--surface-2);
    border-color: var(--down);
  }
  .stale-retry:disabled {
    opacity: 0.55;
    cursor: default;
  }
</style>
