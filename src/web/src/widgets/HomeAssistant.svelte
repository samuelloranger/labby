<script lang="ts">
  import Icon from '../components/Icon.svelte';
  import StaleNotice from '../components/StaleNotice.svelte';
  import { getStore, type HomeAssistantData, type HomeAssistantEntity, type WidgetState } from '$lib/stores';
  import { pulseOnChange } from '$lib/motion';
  import { formatTimestamp } from '$lib/utils';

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

  // Basic controls by domain, mirroring the server-side allowlist:
  // light/switch/fan/input_boolean/automation toggle on/off, scene/script
  // activate, cover toggles. Sensors and unknown/unavailable entities stay
  // read-only — a sensor with no control must never render a button that
  // can only fail.
  const TURN_DOMAINS = new Set(['light', 'switch', 'fan', 'input_boolean', 'automation']);
  const ACTIVATE_DOMAINS = new Set(['scene', 'script']);

  // pressed = render a switch (state text is redundant for on/off domains);
  // icon = render a compact icon button instead.
  type Control = { action: string; label: string; pressed?: boolean; icon?: string };

  function controlFor(entity: HomeAssistantEntity): Control | null {
    if (entity.state === 'unavailable' || entity.state === 'unknown') return null;
    if (TURN_DOMAINS.has(entity.domain)) {
      const on = entity.state === 'on';
      return {
        action: on ? 'turn_off' : 'turn_on',
        label: on ? `Turn off ${entity.name}` : `Turn on ${entity.name}`,
        pressed: on,
      };
    }
    if (ACTIVATE_DOMAINS.has(entity.domain)) {
      return { action: 'activate', label: `Activate ${entity.name}`, icon: 'play' };
    }
    if (entity.domain === 'cover') {
      return { action: 'toggle', label: `Toggle ${entity.name}`, icon: 'arrow-up-down' };
    }
    return null;
  }

  // Scene/script states are last-activated timestamps; the raw ISO string
  // would overflow the row and crowd out the Activate button.
  function displayState(entity: HomeAssistantEntity): string {
    if (entity.deviceClass === 'timestamp') return formatTimestamp(entity.state);
    if (
      (entity.domain === 'scene' || entity.domain === 'script') &&
      /^\d{4}-\d{2}-\d{2}T/.test(entity.state)
    ) {
      const d = new Date(entity.state);
      if (!Number.isNaN(d.getTime())) {
        return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
      }
    }
    return entity.state;
  }

  let pendingId = $state<string | null>(null);
  let actionError = $state<string | null>(null);

  // The server refreshes and broadcasts on success, so the new state arrives
  // over SSE; on failure the last good data stays and the error shows inline.
  async function runControl(entity: HomeAssistantEntity, action: string) {
    if (pendingId === entity.entityId) return;
    pendingId = entity.entityId;
    actionError = null;
    try {
      const res = await fetch(`/api/integrations/${integrationId}/action/${action}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ args: [entity.entityId] }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
        throw new Error(
          typeof body?.error === 'string' && body.error ? body.error : 'Home Assistant action failed',
        );
      }
    } catch (err) {
      actionError = err instanceof Error && err.message ? err.message : 'Home Assistant action failed';
    } finally {
      pendingId = null;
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

  {#if state.error && data}
    <StaleNotice error={state.error} {integrationId} {title} />
  {/if}

  {#if state.loading && !data}
    <div class="skeleton" style="height:120px"></div>
  {:else if state.error && !data}
    <p class="state-msg error" role="alert"><span class="dot down" aria-hidden="true"></span>{state.error}</p>
  {:else if visible.length === 0}
    <p class="state-msg">No entities configured</p>
  {:else}
    {#if actionError}
      <p class="state-msg error ha-action-error" role="alert"><span class="dot down" aria-hidden="true"></span>{actionError}</p>
    {/if}
    <div class="rows">
      {#each visible as entity (entity.entityId)}
        {@const control = controlFor(entity)}
        <div class="row" class:bad={entity.state === 'unavailable'} title={entity.entityId}>
          <Icon icon="lucide:{domainIcon(entity)}" fallback={domainIcon(entity)} size={20} />
          <span class="name">{entity.name}</span>
          {#if control?.pressed !== undefined}
            <button
              type="button"
              class="ha-control ha-switch-btn"
              disabled={pendingId === entity.entityId}
              aria-label={control.label}
              aria-pressed={control.pressed}
              onclick={() => runControl(entity, control.action)}
            >
              <span class="ha-track" class:on={control.pressed} aria-hidden="true" use:pulseOnChange={entity.state}>
                <span class="ha-knob"></span>
              </span>
            </button>
          {:else}
            <span class="ha-state" use:pulseOnChange={entity.state}>
              {displayState(entity)}{#if entity.unit} <span class="ha-unit">{entity.unit}</span>{/if}
            </span>
            {#if control}
              <button
                type="button"
                class="ha-control ha-icon-btn"
                disabled={pendingId === entity.entityId}
                aria-label={control.label}
                onclick={() => runControl(entity, control.action)}
              >
                <Icon icon={`lucide:${control.icon}`} fallback={control.icon} size={15} />
              </button>
            {/if}
          {/if}
        </div>
      {/each}
    </div>
    {#if entities.length > limit}
      <p class="ha-more">+{entities.length - limit} more</p>
    {/if}
  {/if}
</section>

<style>
  .row > :global(.ic) {
    flex: none;
  }
  /* Leave room for the name even when a sensor reports a whole sentence. */
  .row .name {
    min-width: 30%;
  }
  .ha-state {
    color: var(--ink);
    font-size: 0.88rem;
    font-weight: 700;
    font-variant-numeric: tabular-nums;
    overflow-wrap: anywhere;
    text-align: end;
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
  .ha-action-error {
    margin-bottom: 10px;
  }
  .ha-control {
    flex: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-family: inherit;
    color: var(--ink);
    cursor: pointer;
  }
  .ha-control:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
  .ha-control:disabled {
    opacity: 0.5;
    cursor: wait;
  }
  /* On/off switch: track + knob only (the button carries the accessible
     name/pressed state); sized so compact paired rows keep room for names. */
  .ha-switch-btn {
    padding: 4px 2px;
    background: none;
    border: none;
  }
  .ha-track {
    position: relative;
    width: 36px;
    height: 20px;
    flex: none;
    border-radius: 999px;
    background: var(--surface-2);
    border: 1px solid var(--glass-brd);
    transition: background-color 0.18s var(--ease);
  }
  .ha-track.on {
    background: var(--accent);
    border-color: var(--accent);
  }
  .ha-knob {
    position: absolute;
    top: 2px;
    left: 2px;
    width: 14px;
    height: 14px;
    border-radius: 50%;
    background: var(--ink-dim);
    transition: transform 0.18s var(--ease);
  }
  .ha-track.on .ha-knob {
    transform: translateX(16px);
    background: #fff;
  }
  /* Activate (scene/script) and cover toggle: compact circular icon button. */
  .ha-icon-btn {
    width: 32px;
    height: 32px;
    padding: 0;
    background: var(--glass-2);
    border: 1px solid var(--glass-brd);
    border-radius: 50%;
  }
  .ha-icon-btn:hover:not(:disabled) {
    border-color: var(--accent);
    color: var(--accent-ink);
  }
  @media (max-width: 640px) {
    /* 44px touch target on phone sizes (WCAG 2.5.8); the visual glyph
       stays compact inside the larger hit area. */
    .ha-control {
      min-width: 44px;
      min-height: 44px;
    }
  }
</style>
