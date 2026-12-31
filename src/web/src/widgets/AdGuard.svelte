<script lang="ts">
  import Icon from '../components/Icon.svelte';
  import StaleNotice from '../components/StaleNotice.svelte';
  import { getStore, type AdGuardData, type WidgetState } from '$lib/stores';
  import { formatNumber } from '$lib/utils';

  let { title, integrationId }: { title: string; integrationId: number } = $props();
  const store = $derived(getStore(integrationId));
  const state = $derived($store as WidgetState<AdGuardData>);
  let toggling = $state(false);

  async function toggleProtection() {
    if (!state.data || toggling) return;
    toggling = true;
    try {
      await fetch(`/api/integrations/${integrationId}/action/protection`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ args: [!state.data.protectionEnabled] }),
      });
    } finally {
      toggling = false;
    }
  }

  function onKey(e: KeyboardEvent) {
    if (e.key === ' ' || e.key === 'Enter') {
      e.preventDefault();
      void toggleProtection();
    }
  }
</script>

<section class="card" class:stale={state.stale}>
  <div class="chead">
    <span class="ti">
      <span class="ibox"><Icon icon="di:adguard-home" fallback="shield" size={20} /></span>
      {title}
    </span>
  </div>

  {#if state.error && state.data}
    <StaleNotice error={state.error} {integrationId} {title} />
  {/if}

  {#if state.loading && !state.data}
    <div class="skeleton" style="height:120px"></div>
  {:else if state.error && !state.data}
    <p class="state-msg error" role="alert"><span class="dot down" aria-hidden="true"></span>{state.error}</p>
  {:else if state.data}
    <div class="gauges">
      <div class="gauge"><div class="v">{formatNumber(state.data.queries)}</div><div class="k">Queries · 24h</div></div>
      <div class="gauge"><div class="v accent">{state.data.blockedPercent}%</div><div class="k">Blocked</div></div>
      <div class="gauge"><div class="v">{state.data.avgLatencyMs}ms</div><div class="k">Avg latency</div></div>
      <div class="gauge"><div class="v">{formatNumber(state.data.rulesCount)}</div><div class="k">Rules</div></div>
    </div>
    <div class="toggle-row">
      <span class="k">Protection</span>
      <button
        class="sw"
        class:on={state.data.protectionEnabled}
        role="switch"
        aria-checked={state.data.protectionEnabled}
        aria-label="Toggle AdGuard protection"
        disabled={toggling}
        onclick={toggleProtection}
        onkeydown={onKey}
      ><i></i></button>
    </div>
  {/if}
</section>
