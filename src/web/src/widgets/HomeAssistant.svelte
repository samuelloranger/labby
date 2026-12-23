<script lang="ts">
  import Icon from '../components/Icon.svelte';
  import { getStore, type HomeAssistantData, type HomeAssistantEntity, type WidgetState } from '$lib/stores';
  import { pulseOnChange } from '$lib/motion';

  let {
    title,
    integrationId,
    max,
  }: { title: string; integrationId: number; max?: number } = $props();

  const store = $derived(getStore(integrationId));
  const state = $derived($store as WidgetState<HomeAssistantData>);
  const data = $derived(state.data);
  const entities = $derived(data?.entities ?? []);
  // Absent max defaults to 10; an explicit max <= 0 shows none (mirrors the
  // server, which fetches nothing for max <= 0).
  const limit = $derived.by(() => {
    if (max === undefined || max === null) return 10;
    const n = Number(max);
    return Number.isFinite(n) ? Math.max(0, Math.round(n)) : 10;
  });
  const visible = $derived(entities.slice(0, limit));

  // Read-only: Home Assistant's own mdi: icons cannot render through the
  // lucide set, so the domain (refined by device_class for sensors) picks a
  // lucide glyph instead.
  function domainIcon(entity: HomeAssistantEntity): string {
    const deviceClass = entity.deviceClass ?? '';
    if (deviceClass === 'temperature' || deviceClass === 'climate') return 'thermometer';
    if (deviceClass === 'humidity') return 'droplet';
    if (deviceClass === 'power' || deviceClass === 'energy') return 'zap';
    if (deviceClass === 'illuminance') return 'sun';
    switch (entity.domain) {
      case 'light':
        return 'lightbulb';
      case 'sensor':
        return 'gauge';
      case 'switch':
        return 'plug';
      case 'binary_sensor':
        return 'activity';
      case 'climate':
        return 'thermometer';
      case 'fan':
        return 'wind';
      case 'lock':
        return 'lock';
      case 'media_player':
        return 'tv';
      case 'person':
        return 'users';
      case 'device_tracker':
        return 'map-pin';
      case 'sun':
        return 'sun';
      case 'vacuum':
        return 'bot';
      case 'camera':
        return 'camera';
      case 'cover':
        return 'home';
      default:
        return 'box';
    }
  }
</script>

<section class="card" class:stale={state.stale}>
  <div class="chead">
    <span class="ti">
      <span class="ibox"><Icon icon="di:home-assistant" fallback="home" size={18} /></span>
      {title}
    </span>
    {#if entities.length}<span class="meta">{entities.length}</span>{/if}
  </div>

  {#if state.loading && !data}
    <div class="skeleton" style="height:120px"></div>
  {:else if state.error && !data}
    <p class="state-msg error" role="alert"><span class="dot down" aria-hidden="true"></span>{state.error}</p>
  {:else if visible.length === 0}
    <p class="state-msg">No entities configured</p>
  {:else}
    <div class="rows">
      {#each visible as entity (entity.entityId)}
        <div class="row" class:bad={entity.state === 'unavailable'} title={entity.entityId}>
          <Icon icon="lucide:{domainIcon(entity)}" fallback={domainIcon(entity)} size={20} />
          <span class="name">{entity.name}</span>
          <span class="ha-state" use:pulseOnChange={entity.state}>
            {entity.state}{#if entity.unit} <span class="ha-unit">{entity.unit}</span>{/if}
          </span>
        </div>
      {/each}
    </div>
    {#if entities.length > limit}
      <p class="ha-more">+{entities.length - limit} more</p>
    {/if}
  {/if}
</section>

<style>
  .ha-state {
    color: var(--ink);
    font-size: 0.88rem;
    font-weight: 700;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .row.bad .ha-state {
    color: var(--down);
  }
  .ha-unit {
    color: var(--ink-dim);
    font-weight: 600;
  }
  .ha-more {
    margin-top: 10px;
    color: var(--ink-faint);
    font-size: 0.76rem;
    font-weight: 600;
  }
</style>
