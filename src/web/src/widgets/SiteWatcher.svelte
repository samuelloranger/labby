<script lang="ts">
  import Icon from '../components/Icon.svelte';
  import StaleNotice from '../components/StaleNotice.svelte';
  import { getStore, type SiteWatcherData, type WidgetState } from '$lib/stores';
  import { pulseOnChange } from '$lib/motion';

  let { title, integrationId, max = 10 }: { title: string; integrationId: number; max?: number } =
    $props();

  const store = $derived(getStore(integrationId));
  const state = $derived($store as WidgetState<SiteWatcherData>);
  const data = $derived(state.data);
  const domains = $derived(data?.domains ?? []);
  const visible = $derived(domains.slice(0, max));
  const available = $derived(domains.filter((d) => d.status === 'available').length);

  const STATUS_LABELS: Record<SiteWatcherData['domains'][number]['status'], string> = {
    available: 'Available',
    unavailable: 'Unavailable',
    paused: 'Paused',
    no_recent_data: 'No recent data',
    unknown: 'Unknown',
  };

  function dotClass(status: SiteWatcherData['domains'][number]['status']): string {
    if (status === 'available') return 'ok';
    if (status === 'unavailable') return 'down';
    if (status === 'no_recent_data') return 'warn';
    return '';
  }

  function formatPercent(n: number): string {
    const s = n.toFixed(1);
    return `${s.endsWith('.0') ? s.slice(0, -2) : s}%`;
  }

  function formatCount(n: number | null): string {
    return n == null ? '—' : n.toLocaleString();
  }
</script>

<section class="card" class:stale={state.stale}>
  <div class="chead">
    <span class="ti">
      <span class="ibox"><Icon icon="lucide:activity" fallback="activity" size={17} /></span>
      {title}
    </span>
    {#if data && domains.length > 0}
      <span class="meta">{available} / {domains.length} available</span>
    {/if}
  </div>

  {#if state.error && data}
    <StaleNotice error={state.error} {integrationId} {title} />
  {/if}

  {#if state.loading && !data}
    <div class="skeleton" style="height:160px"></div>
  {:else if state.error && !data}
    <p class="state-msg error" role="alert"><span class="dot down" aria-hidden="true"></span>{state.error}</p>
  {:else if domains.length === 0}
    <p class="state-msg">No domains published</p>
  {:else if data}
    <div class="gauges">
      <div class="gauge">
        <div class="v accent">{data.successPercent != null ? formatPercent(data.successPercent) : '—'}</div>
        <div class="k">Availability · {data.days === 1 ? '24h' : `${data.days}d`}</div>
      </div>
      <div class="gauge">
        <div class="v">{formatCount(data.sampleCount)}</div>
        <div class="k">Checks</div>
      </div>
      <div class="gauge">
        <div class="v">{formatCount(data.successful)}</div>
        <div class="k">Successful</div>
      </div>
      <div class="gauge">
        <div class="v" class:bad={(data.failed ?? 0) > 0}>{formatCount(data.failed)}</div>
        <div class="k">Failed</div>
      </div>
    </div>

    <div class="rows">
      {#each visible as d (d.domain)}
        <div class="row" class:bad={d.status === 'unavailable'}>
          <span class="dot {dotClass(d.status)}" use:pulseOnChange={d.status}></span>
          <span class="name">{d.domain}</span>
          {#if d.status !== 'available'}
            <span class="sw-status sw-status-{d.status}">{STATUS_LABELS[d.status]}</span>
          {/if}
          <span class="sw-pct">{d.successPercent != null ? formatPercent(d.successPercent) : '—'}</span>
        </div>
      {/each}
    </div>
    {#if domains.length > max}
      <p class="sw-more">+{domains.length - max} more</p>
    {/if}
  {/if}
</section>

<style>
  .gauge .v {
    font-variant-numeric: tabular-nums;
  }
  .gauge .v.bad {
    color: var(--down);
  }
  .sw-pct {
    color: var(--ink-dim);
    font-size: 0.82rem;
    font-weight: 700;
    font-variant-numeric: tabular-nums;
  }
  .row.bad .sw-pct {
    color: var(--down);
  }
  .sw-status {
    font-size: 0.72rem;
    font-weight: 700;
    white-space: nowrap;
  }
  .sw-status-unavailable {
    color: var(--down);
  }
  .sw-status-no_recent_data {
    color: var(--warn);
  }
  .sw-status-paused,
  .sw-status-unknown {
    color: var(--ink-faint);
  }
  .sw-more {
    margin-top: 10px;
    color: var(--ink-faint);
    font-size: 0.76rem;
    font-weight: 600;
  }
</style>
