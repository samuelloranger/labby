<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { flip } from 'svelte/animate';
  import { ArrowLeft, ChevronDown, ChevronUp, Database, Pencil, Plus, Smartphone, Trash2 } from '@lucide/svelte';
  import Icon from './components/Icon.svelte';
  import IntegrationForm from './components/IntegrationForm.svelte';
  import BackupPanel from './components/BackupPanel.svelte';
  import type { IntegrationRow, IntegrationTypeMeta } from '$lib/types';
  import { moveIdBy, moveIdTo, resolveMobileOrder, withScopeOrder } from '$lib/order';
  import { createOrderSaver, postOrder } from '$lib/order-saver';
  import { motionMs } from '$lib/motion';

  let types = $state<IntegrationTypeMeta[]>([]);
  let rows = $state<IntegrationRow[]>([]);
  let loading = $state(true);
  let saving = $state(false);
  let error = $state<string | null>(null);
  // Save failures belong to the open form dialog, not the page behind it:
  // the modal backdrop would dim and inert a page-level alert.
  type SaveError = { message: string; field?: string };
  let saveError = $state<SaveError | null>(null);

  let editing = $state<IntegrationRow | null>(null);
  let formOpen = $state(false);
  let formType = $state('');

  const TYPE_ICONS: Record<string, string> = {
    monitor: 'lucide:activity',
    docker: 'di:docker',
    qbittorrent: 'di:qbittorrent',
    transmission: 'di:transmission',
    sabnzbd: 'di:sabnzbd',
    adguard: 'di:adguard-home',
    jellyfin: 'di:jellyfin',
    emby: 'di:emby',
    plex: 'di:plex',
    beszel: 'di:beszel',
    radarr: 'di:radarr',
    sonarr: 'di:sonarr',
    seerr: 'di:seerr',
    rawkoon: '/icons/rawkoon.png',
    c411: '/icons/c411.png',
    reddit: 'di:reddit',
    hackernews: 'di:hacker-news',
    weather: '/icons/openweather.png',
    calendar: 'lucide:calendar',
    speedtest: '/icons/speedtest-tracker.svg',
    sitewatcher: 'lucide:activity',
    bookmarks: 'lucide:layout-grid',
    homeassistant: 'di:home-assistant',
  };

  const selectedMeta = $derived(types.find((t) => t.type === formType));

  function openAdd(type: string) {
    if (!types.some((t) => t.type === type)) return;
    editing = null;
    formType = type;
    formOpen = true;
    error = null;
    saveError = null;
  }

  function openEdit(row: IntegrationRow) {
    editing = row;
    formType = row.type;
    formOpen = true;
    error = null;
    saveError = null;
  }

  function closeForm() {
    formOpen = false;
    editing = null;
    saveError = null;
  }

  async function load() {
    loading = true;
    error = null;
    try {
      const [typesRes, rowsRes] = await Promise.all([
        fetch('/api/integrations/types'),
        fetch('/api/integrations'),
      ]);
      if (!typesRes.ok || !rowsRes.ok) throw new Error('Failed to load integrations');
      types = await typesRes.json();
      rows = await rowsRes.json();
    } catch (e) {
      error = e instanceof Error ? e.message : 'Unknown error';
    } finally {
      loading = false;
    }
  }

  onMount(() => {
    void load();
  });

  type SavePayload = {
    name: string;
    type: string;
    config: Record<string, unknown>;
    enabled: boolean;
    refreshSeconds: number | null;
  };

  async function saveForm(payload: SavePayload) {
    saving = true;
    saveError = null;
    try {
      const res = editing
        ? await fetch(`/api/integrations/${editing.id}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          })
        : await fetch('/api/integrations', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string; field?: string };
        // Keep the dialog open with the user's input and show the failure
        // inside it; a page-level alert would sit behind the modal backdrop.
        saveError = {
          message: data.error ?? 'Failed to save integration',
          ...(data.field ? { field: data.field } : {}),
        };
        return;
      }
      closeForm();
      await load();
    } catch {
      saveError = { message: 'Failed to save integration — the server could not be reached' };
    } finally {
      saving = false;
    }
  }

  async function removeRow(row: IntegrationRow) {
    if (!confirm(`Delete integration "${row.name}"?`)) return;
    saving = true;
    error = null;
    try {
      const res = await fetch(`/api/integrations/${row.id}`, { method: 'DELETE' });
      if (!res.ok) throw new Error('Failed to delete integration');
      await load();
    } catch (e) {
      error = e instanceof Error ? e.message : 'Unknown error';
    } finally {
      saving = false;
    }
  }

  let dragIndex = $state<number | null>(null);

  /** Show a new desktop order. Positions move with it: the mobile list below follows them. */
  function setDesktopOrder(next: IntegrationRow[]) {
    rows = next.map((r, position) => ({ ...r, position }));
  }

  async function persistOrder() {
    try {
      await fetch('/api/integrations/reorder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: rows.map((r) => r.id) }),
      });
    } catch {
      /* order will resync on next load */
    }
  }

  function onDragStart(i: number) {
    dragIndex = i;
  }
  function onDragOver(e: DragEvent, i: number) {
    e.preventDefault();
    if (dragIndex === null || dragIndex === i) return;
    const next = [...rows];
    const [moved] = next.splice(dragIndex, 1);
    next.splice(i, 0, moved);
    setDesktopOrder(next);
    dragIndex = i;
  }
  function onDrop() {
    dragIndex = null;
    void persistOrder();
  }

  // Touch/keyboard-friendly reorder (HTML5 drag doesn't fire on iOS Safari).
  function move(i: number, dir: -1 | 1) {
    const j = i + dir;
    if (j < 0 || j >= rows.length) return;
    const next = [...rows];
    [next[i], next[j]] = [next[j], next[i]];
    setDesktopOrder(next);
    void persistOrder();
  }

  // --- mobile (phone) order ---------------------------------------------
  // Phones (≤720px, single column) can follow their own order without ever
  // touching the desktop `position` values above. Saves are instant; the
  // dashboard's phone arrange mode writes to the same store.
  let mobileAnnouncement = $state('');
  let mobileError = $state<string | null>(null);
  const mobileRows = $derived(resolveMobileOrder(rows));
  const hasCustomMobile = $derived(rows.some((r) => (r.mobilePosition ?? null) !== null));

  /** Current phone order; null while phones follow the desktop. */
  function mobileOrder(): number[] | null {
    return hasCustomMobile ? mobileRows.map((r) => r.id) : null;
  }

  function showMobileOrder(ids: number[] | null) {
    rows = ids === null ? rows.map((r) => ({ ...r, mobilePosition: null })) : withScopeOrder(rows, ids, true);
  }

  const mobileSaver = createOrderSaver<number[] | null>({
    save: (ids) => postOrder(ids, true),
    revert: (ids) => {
      showMobileOrder(ids);
      mobileError = 'Could not save the mobile order, so the last saved order is back. Check the connection and try again.';
      mobileAnnouncement = mobileError;
    },
  });

  function setMobileOrder(ids: number[] | null) {
    const previous = mobileOrder();
    mobileError = null;
    showMobileOrder(ids);
    mobileSaver.push(ids, previous);
  }

  function moveMobileTo(row: IntegrationRow, target: number[]) {
    if (target.join() === mobileRows.map((r) => r.id).join()) return;
    setMobileOrder(target);
    mobileAnnouncement = `${row.name} moved to position ${target.indexOf(row.id) + 1} of ${target.length} in the mobile order`;
  }

  async function moveMobile(e: MouseEvent, row: IntegrationRow, dir: -1 | 1) {
    const button = e.currentTarget as HTMLButtonElement;
    moveMobileTo(row, moveIdBy(mobileRows.map((r) => r.id), row.id, dir));
    // Moving the row drops focus, and at either end the button is now disabled.
    await tick();
    const buttons = [...(button.closest('li')?.querySelectorAll('button') ?? [])];
    (button.disabled ? buttons.find((b) => !b.disabled) : button)?.focus();
  }

  function resetMobileOrder() {
    setMobileOrder(null);
    mobileAnnouncement = 'Mobile order cleared. Phones now follow the desktop order.';
  }
</script>

<div class="page settings-page">
  <div class="settings-bar">
    <button class="iconbtn" onclick={() => (window.location.hash = '')} aria-label="Back to dashboard" title="Back to dashboard">
      <ArrowLeft size={18} />
    </button>
    <div class="settings-heading">
      <span class="settings-eyebrow"><Database size={13} /> Configuration</span>
      <h1>Manage Services</h1>
      <p class="settings-sub">Add integrations with URLs, API keys, and per-instance settings. Everything is stored in the SQLite database — credentials never leave the server.</p>
    </div>
  </div>

  {#if error}
    <p class="state-msg error" role="alert">{error}</p>
  {/if}

  {#if loading}
    <div class="services-grid">
      {#each Array(6) as _}
        <div class="svc-card"><div class="skeleton" style="height:104px"></div></div>
      {/each}
    </div>
  {:else}
    <div class="services-grid">
      {#each rows as row, i (row.id)}
        <div
          class="svc-card"
          class:dragging={dragIndex === i}
          draggable="true"
          ondragstart={() => onDragStart(i)}
          ondragover={(e) => onDragOver(e, i)}
          ondrop={onDrop}
          ondragend={() => (dragIndex = null)}
        >
          <div class="svc-head">
            <span class="drag-handle" aria-hidden="true" title="Drag to reorder">⠿</span>
            <span class="svc-mark"><Icon icon={TYPE_ICONS[row.type] ?? 'lucide:box'} fallback="box" size={20} /></span>
            <div class="svc-title">
              <h3 title={row.name}>{row.name}</h3>
              <span class="svc-status" class:on={row.enabled}>
                {types.find((t) => t.type === row.type)?.label ?? row.type}{row.enabled ? '' : ' · disabled'}
              </span>
            </div>
            <div class="row-actions">
              <button type="button" class="btn-icon move-btn" onclick={() => move(i, -1)} disabled={i === 0} aria-label="Move up" title="Move up">
                <ChevronUp size={15} />
              </button>
              <button type="button" class="btn-icon move-btn" onclick={() => move(i, 1)} disabled={i === rows.length - 1} aria-label="Move down" title="Move down">
                <ChevronDown size={15} />
              </button>
              <button type="button" class="btn-icon" onclick={() => openEdit(row)} aria-label="Edit" title="Edit">
                <Pencil size={15} />
              </button>
              <button type="button" class="btn-icon danger" onclick={() => removeRow(row)} aria-label="Delete" title="Delete">
                <Trash2 size={15} />
              </button>
            </div>
          </div>
        </div>
      {/each}
    </div>

    <div class="svc-card wide mobile-order">
      <div class="svc-head">
        <span class="svc-mark on"><Smartphone size={16} /></span>
        <div class="svc-title">
          <h3>Mobile order</h3>
          <span class="svc-status">
            {hasCustomMobile ? 'Custom phone order — desktop order is unchanged' : 'Phones currently follow the desktop order'}
          </span>
        </div>
      </div>
      <p class="mobile-help">
        On phones (720px and under) Labby is a single column, so this order puts the widgets you
        check first up top. Moving things here never changes the desktop order above, and desktop
        changes never overwrite a custom mobile order. Disabled services keep their place here but
        stay hidden on the dashboard.
      </p>
      {#if mobileError}
        <p class="state-msg error" role="alert">{mobileError}</p>
      {/if}
      <ol class="mobile-list">
        {#each mobileRows as row, i (row.id)}
          <li class="mobile-row" class:disabled-row={!row.enabled} animate:flip={{ duration: motionMs(220) }}>
            <span class="mobile-rank" aria-hidden="true">{i + 1}</span>
            <span class="mobile-names">
              <strong title={row.name}>{row.name}</strong>
              <span>{types.find((t) => t.type === row.type)?.label ?? row.type}{row.enabled ? '' : ' · disabled'}</span>
            </span>
            <label class="sr-only" for={`mobile-pos-${row.id}`}>Move {row.name} to position</label>
            <select
              id={`mobile-pos-${row.id}`}
              class="mobile-pos-select"
              value={i + 1}
              onchange={(e) => moveMobileTo(row, moveIdTo(mobileRows.map((r) => r.id), row.id, Number(e.currentTarget.value) - 1))}
            >
              {#each mobileRows as _candidate, pos}
                <option value={pos + 1}>{pos + 1}</option>
              {/each}
            </select>
            <button
              type="button"
              class="btn-icon mobile-btn"
              onclick={(e) => moveMobile(e, row, -1)}
              disabled={i === 0}
              aria-label={`Move ${row.name} up in mobile order`}
              title={`Move ${row.name} up`}
            >
              <ChevronUp size={16} />
            </button>
            <button
              type="button"
              class="btn-icon mobile-btn"
              onclick={(e) => moveMobile(e, row, 1)}
              disabled={i === mobileRows.length - 1}
              aria-label={`Move ${row.name} down in mobile order`}
              title={`Move ${row.name} down`}
            >
              <ChevronDown size={16} />
            </button>
          </li>
        {/each}
      </ol>
      <div class="mobile-actions">
        <p class="mobile-status">
          {hasCustomMobile ? 'Custom mobile order, saved automatically.' : 'No custom mobile order yet — phones use the desktop order.'}
        </p>
        <button type="button" class="mobile-reset" onclick={resetMobileOrder} disabled={!hasCustomMobile}>
          Use desktop order
        </button>
      </div>
      <p class="sr-only" role="status" aria-live="polite">{mobileAnnouncement}</p>
    </div>

    <div class="svc-card wide">
      <div class="svc-head">
        <span class="svc-mark on"><Plus size={16} /></span>
        <div class="svc-title">
          <h3>Add Integration</h3>
          <span class="svc-status">Choose a service type to configure</span>
        </div>
      </div>
      <div class="type-grid">
        {#each types as t}
          <button type="button" class="type-pick" onclick={() => openAdd(t.type)}>
            <Icon icon={TYPE_ICONS[t.type] ?? 'lucide:box'} fallback="box" size={18} />
            {t.label}
          </button>
        {/each}
      </div>
    </div>
  {/if}

  <BackupPanel bind:error />
</div>

{#if formOpen && selectedMeta}
  <IntegrationForm meta={selectedMeta} row={editing} {saving} {saveError} onsubmit={saveForm} oncancel={closeForm} />
{/if}

<style>
  .settings-page {
    max-width: 1080px;
    margin: 0 auto;
  }

  .settings-bar {
    display: flex;
    align-items: flex-start;
    gap: 16px;
    margin-bottom: 28px;
  }
  .settings-bar .iconbtn {
    margin-top: 2px;
    text-decoration: none;
    flex: none;
  }
  .settings-heading h1 {
    font-size: 1.7rem;
    font-weight: 800;
    letter-spacing: -0.025em;
    line-height: 1.1;
  }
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

  .services-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(280px, 100%), 1fr));
    gap: 18px;
    margin-bottom: 18px;
  }

  .svc-card {
    /* Grid items default to min-width:auto, so a long unbroken name would
       blow the track out instead of letting the title wrap inside it. */
    min-width: 0;
    background: var(--glass);
    -webkit-backdrop-filter: var(--blur);
    backdrop-filter: var(--blur);
    border: 1px solid var(--glass-brd);
    border-radius: var(--radius);
    padding: 18px;
    box-shadow: var(--shadow), inset 0 1px 0 var(--glass-hi);
  }
  .svc-card.wide {
    margin-bottom: 18px;
  }

  .svc-head {
    display: flex;
    align-items: center;
    gap: 11px;
  }
  .svc-mark {
    width: 34px;
    height: 34px;
    flex: none;
    border-radius: 10px;
    display: grid;
    place-items: center;
    background: var(--surface);
    color: var(--ink-dim);
    overflow: hidden;
  }
  .svc-mark.on {
    background: var(--accent-soft);
    color: var(--accent-ink);
    font-weight: 800;
  }
  .svc-title {
    display: flex;
    flex-direction: column;
    gap: 1px;
    min-width: 0;
    flex: 1;
  }
  .svc-title h3 {
    font-size: 1rem;
    font-weight: 700;
    letter-spacing: -0.01em;
    /* Wrap inside the card, capped at three lines with an ellipsis (the full
       name is in the title tooltip) instead of spilling across the page. */
    overflow-wrap: anywhere;
    display: -webkit-box;
    -webkit-line-clamp: 3;
    line-clamp: 3;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .svc-status {
    font-size: 0.72rem;
    font-weight: 600;
    color: var(--ink-faint);
  }
  .svc-status.on {
    color: var(--ok);
  }

  .row-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    flex: none;
    /* Two buttons per row: four in a row left the title a ~47px column where
       even ordinary names overflowed and long ones spilled across the page. */
    width: 74px;
    justify-content: flex-end;
  }
  .btn-icon {
    width: 34px;
    height: 34px;
    display: grid;
    place-items: center;
    border: 1px solid var(--glass-brd);
    background: var(--glass-2);
    color: var(--ink-dim);
    border-radius: var(--radius-sm);
    cursor: pointer;
  }
  .btn-icon.danger:hover {
    color: var(--down);
    border-color: var(--down);
  }

  .type-grid {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    margin-top: 12px;
  }
  .type-pick {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 8px 12px;
    border: 1px solid var(--glass-brd);
    background: var(--glass-2);
    border-radius: var(--pill);
    font-family: inherit;
    font-size: 0.82rem;
    font-weight: 600;
    color: var(--ink);
    cursor: pointer;
  }
  .type-pick:hover {
    border-color: var(--accent);
    color: var(--accent-ink);
  }

  @media (max-width: 640px) {
    /* roomier touch targets on phones */
    .btn-icon {
      width: 40px;
      height: 40px;
    }
    .row-actions {
      width: 86px;
    }
  }

  .svc-card[draggable='true'] { cursor: default; }
  .svc-card.dragging { opacity: 0.5; }
  .drag-handle {
    cursor: grab;
    color: var(--ink-faint);
    font-size: 18px;
    line-height: 1;
    user-select: none;
    padding-right: 2px;
  }
  .drag-handle:active { cursor: grabbing; }

  .mobile-order {
    margin-bottom: 18px;
  }

  .mobile-help {
    color: var(--ink-dim);
    font-size: 0.88rem;
    margin-top: 10px;
    max-width: 65ch;
  }

  .mobile-list {
    list-style: none;
    margin-top: 8px;
  }

  .mobile-row {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 10px 0;
    border-bottom: 1px solid var(--glass-brd);
    min-width: 0;
  }

  .mobile-row:last-child {
    border-bottom: none;
  }

  .mobile-row.disabled-row {
    opacity: 0.65;
  }

  .mobile-rank {
    flex: none;
    width: 28px;
    text-align: center;
    font-weight: 700;
    color: var(--ink-dim);
    font-variant-numeric: tabular-nums;
  }

  .mobile-names {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 1px;
  }

  .mobile-names strong {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .mobile-names span {
    font-size: 0.74rem;
    font-weight: 600;
    color: var(--ink-faint);
  }

  .mobile-pos-select {
    flex: none;
    width: 58px;
    height: 44px;
    border-radius: var(--radius-sm);
    border: 1px solid var(--glass-brd);
    background: var(--glass-2);
    color: var(--ink);
    font: 700 0.85rem var(--font);
    text-align: center;
    cursor: pointer;
  }

  .btn-icon.mobile-btn {
    width: 44px;
    height: 44px;
    flex: none;
  }

  .mobile-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px 16px;
    margin-top: 14px;
  }

  .mobile-status {
    flex: 1 1 240px;
    font-size: 0.85rem;
    color: var(--ink-dim);
  }

  .mobile-reset {
    min-height: 44px;
    padding: 8px 18px;
    border-radius: var(--pill);
    border: 1px solid var(--glass-brd);
    background: var(--glass-2);
    color: var(--ink);
    font: 700 0.85rem var(--font);
    cursor: pointer;
  }

  .mobile-reset:hover:not(:disabled) {
    border-color: var(--accent);
    color: var(--accent-ink);
  }

  .mobile-reset:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  /* Touch: arrow buttons reorder (HTML5 drag doesn't fire on iOS), hide drag handle. */
  @media (pointer: coarse) {
    .drag-handle { display: none; }
    .svc-card[draggable='true'] { cursor: default; }
  }
</style>
