<script lang="ts">
  import { Film, Tv } from '@lucide/svelte';
  import Icon from '../components/Icon.svelte';
  import { getStore, type SeerrData, type WidgetState } from '$lib/stores';

  let { title, integrationId, max = 5 }: { title: string; integrationId: number; max?: number } =
    $props();

  const store = $derived(getStore(integrationId));
  const state = $derived($store as WidgetState<SeerrData>);
  const data = $derived(state.data);
  // Same clamp as the server's resolveMax (seerr.ts): a stored max of 0 or
  // negative would otherwise slice to nothing and print a bogus "+N more".
  const effectiveMax = $derived.by(() => {
    const n = Number(max);
    return Number.isFinite(n) ? Math.min(20, Math.max(1, Math.round(n))) : 5;
  });
  const requests = $derived((data?.requests ?? []).slice(0, effectiveMax));
  // Key poster failures by URL (like C411's failedAvatar === avatarSrc), not
  // by request id: a later poll returning a different URL must retry it.
  let failedPosters = $state<Record<string, boolean>>({});

  function posterFailed(url: string | null): boolean {
    return url != null && failedPosters[url] === true;
  }

  function markPosterFailed(url: string | null) {
    if (url) failedPosters[url] = true;
  }

  const STATUS_LABELS: Record<SeerrData['requests'][number]['status'], string> = {
    pending: 'Pending',
    approved: 'Approved',
    declined: 'Declined',
    failed: 'Failed',
    completed: 'Completed',
    unknown: 'Unknown',
  };

  function dotClass(status: SeerrData['requests'][number]['status']): string {
    if (status === 'pending') return 'warn';
    if (status === 'approved' || status === 'completed') return 'ok';
    if (status === 'failed') return 'down';
    return '';
  }

  function metaLine(r: SeerrData['requests'][number]): string {
    const parts: string[] = [];
    if (r.mediaType === 'movie') parts.push('Movie');
    else if (r.mediaType === 'tv') parts.push('TV');
    if (r.requestedBy) parts.push(`Requested by ${r.requestedBy}`);
    if (r.requestedAt) {
      const d = new Date(r.requestedAt);
      if (!Number.isNaN(d.getTime())) {
        parts.push(d.toLocaleDateString([], { month: 'short', day: 'numeric' }));
      }
    }
    return parts.join(' · ');
  }
</script>

<section class="card" class:stale={state.stale}>
  <div class="chead">
    <span class="ti">
      <span class="ibox"><Icon icon="di:seerr" fallback="film" size={20} /></span>
      {title}
    </span>
    {#if data && data.pending != null && data.pending > 0}
      <span class="meta">{data.pending} pending</span>
    {/if}
  </div>

  {#if state.loading && !data}
    <div class="skeleton" style="height:160px"></div>
  {:else if state.error && !data}
    <p class="state-msg error" role="alert"><span class="dot down" aria-hidden="true"></span>{state.error}</p>
  {:else if data}
    <div class="gauges">
      <div class="gauge">
        <div class="v accent">{data.pending ?? '—'}</div>
        <div class="k">Pending requests</div>
      </div>
      <div class="gauge">
        <div class="v">{data.total ?? '—'}</div>
        <div class="k">Total requests</div>
      </div>
    </div>

    {#if requests.length}
      <!-- Own list classes, not .rows/.row: compact density pairs .rows into
           two columns, which crushes poster + title + status into truncation. -->
      <div class="seerr-rows">
        {#each requests as r (r.id)}
          <div class="seerr-row">
            <div class="poster seerr-poster">
              {#if r.posterUrl && !posterFailed(r.posterUrl)}
                <img
                  src={r.posterUrl}
                  alt=""
                  loading="lazy"
                  onerror={() => markPosterFailed(r.posterUrl)}
                />
              {:else if r.mediaType === 'tv'}
                <Tv size={18} aria-hidden="true" />
              {:else}
                <Film size={18} aria-hidden="true" />
              {/if}
            </div>
            <div class="seerr-info">
              <div class="seerr-title" title={r.title}>{r.title}</div>
              {#if metaLine(r)}
                <div class="seerr-meta">{metaLine(r)}</div>
              {/if}
            </div>
            <span class="dot {dotClass(r.status)}" aria-hidden="true"></span>
            <span class="seerr-status seerr-status-{r.status}">{STATUS_LABELS[r.status]}</span>
          </div>
        {/each}
      </div>
      {#if (data.requests?.length ?? 0) > effectiveMax}
        <p class="seerr-more">+{(data.requests?.length ?? 0) - effectiveMax} more</p>
      {/if}
    {:else}
      <p class="state-msg empty">No requests yet</p>
    {/if}
  {/if}
</section>

<style>
  .seerr-rows {
    display: flex;
    flex-direction: column;
  }
  .seerr-row {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 11px 0;
    min-width: 0;
    border-bottom: 1px solid var(--glass-brd);
  }
  .seerr-row:first-child {
    padding-top: 0;
  }
  .seerr-row:last-child {
    border-bottom: none;
    padding-bottom: 0;
  }
  .seerr-poster {
    width: 36px;
    height: 54px;
    border-radius: 9px;
  }
  .seerr-info {
    flex: 1;
    min-width: 0;
  }
  .seerr-title {
    font-weight: 700;
    font-size: 0.9rem;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .seerr-meta {
    font-size: 0.74rem;
    color: var(--ink-faint);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    margin-top: 2px;
  }
  .seerr-status {
    font-size: 0.72rem;
    font-weight: 700;
    white-space: nowrap;
  }
  .seerr-status-pending {
    color: var(--warn);
  }
  .seerr-status-approved,
  .seerr-status-completed {
    color: var(--ok);
  }
  .seerr-status-failed {
    color: var(--down);
  }
  .seerr-status-declined,
  .seerr-status-unknown {
    color: var(--ink-faint);
  }
  .seerr-more {
    margin-top: 10px;
    color: var(--ink-faint);
    font-size: 0.76rem;
    font-weight: 600;
  }
</style>
