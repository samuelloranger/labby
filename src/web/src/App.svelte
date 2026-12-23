<script lang="ts">
  import WidgetHost from './components/WidgetHost.svelte';
  import Header from './components/Header.svelte';
  import { initStream } from '$lib/stores';
  import type { Dashboard, IntegrationRow } from '$lib/types';
  import {
    fullOrderForScope,
    insertionIndexWithout,
    moveIdBy,
    moveIdTo,
    resolveMobileOrder,
    sortDesktop,
    visibleInOrder,
    withScopeOrder,
  } from '$lib/order';
  import { motionMs } from '$lib/motion';
  import { onMount, tick } from 'svelte';
  import { flip } from 'svelte/animate';
  import { Check, ChevronDown, ChevronUp, GripVertical, RotateCcw, Undo2, X } from '@lucide/svelte';

  let { config }: { config: Dashboard } = $props();

  const MOBILE_QUERY = '(max-width: 720px)';

  let integrations = $state<IntegrationRow[]>([]);
  let isMobile = $state(typeof matchMedia === 'function' ? matchMedia(MOBILE_QUERY).matches : false);

  // --- arrange mode state -------------------------------------------------
  let arranging = $state(false);
  /** Visible widget ids in the in-progress arrange order. */
  let draftIds = $state<number[]>([]);
  let entryMobile = $state(false);
  /** Full id list (both scopes' rows) at arrange entry, for Cancel/Reset. */
  let sessionSnapshot = $state<number[] | null>(null);
  let undoStack = $state<Array<{ mobile: boolean; ids: number[] }>>([]);
  let announcement = $state('');
  let saveError = $state<string | null>(null);

  // Keyboard pick-up state: arrows preview freely, Space drops (saves),
  // Escape restores the draft from before the pick-up with no save at all.
  let pickedId = $state<number | null>(null);
  let pickupDraft = $state<number[] | null>(null);

  // Pointer drag state: a fixed ghost follows the pointer while the other
  // cards live-reorder underneath (FLIP-animated); the drop is what saves.
  let dragId = $state<number | null>(null);
  let dragStartDraft: number[] | null = null;
  let dragOffset = { x: 0, y: 0 };
  let ghost: HTMLElement | null = null;

  const byId = $derived(new Map(integrations.map((r) => [r.id, r])));

  const visible = $derived(visibleInOrder(integrations, isMobile));

  const displayed = $derived(
    arranging
      ? draftIds.flatMap((id) => {
          const row = byId.get(id);
          return row ? [row] : [];
        })
      : visible,
  );

  const hasCustomMobile = $derived(integrations.some((r) => (r.mobilePosition ?? null) !== null));

  function nameOf(id: number): string {
    return byId.get(id)?.name ?? 'Widget';
  }

  function sameIds(a: readonly number[], b: readonly number[]): boolean {
    return a.length === b.length && a.every((v, i) => v === b[i]);
  }

  function announceMove(id: number, draft: readonly number[]) {
    const idx = draft.indexOf(id);
    if (idx >= 0) announcement = `${nameOf(id)} moved to position ${idx + 1} of ${draft.length}`;
  }

  /** Full id list for a scope from the current rows (no draft applied). */
  function currentFullIds(mobile: boolean): number[] {
    return (mobile ? resolveMobileOrder(integrations) : sortDesktop(integrations)).map((r) => r.id);
  }

  async function persist(fullIds: number[], mobile: boolean): Promise<boolean> {
    try {
      const res = await fetch(mobile ? '/api/integrations/mobile-reorder' : '/api/integrations/reorder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: fullIds }),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  function applyLocal(fullIds: number[], mobile: boolean) {
    integrations = withScopeOrder(integrations, fullIds, mobile);
  }

  /**
   * Save a visible draft order (autosave on drop / button move). Pushes the
   * pre-move full order onto the undo stack; on failure the draft reverts to
   * the rows' saved order so the board never shows an unsaved lie.
   */
  async function commitDraft(targetDraft: number[]): Promise<boolean> {
    const mobile = isMobile;
    const previousFull = currentFullIds(mobile);
    const full = fullOrderForScope(integrations, mobile, targetDraft);
    if (sameIds(full, previousFull)) {
      draftIds = targetDraft;
      return true;
    }
    const ok = await persist(full, mobile);
    if (!ok) {
      draftIds = visibleInOrder(integrations, mobile).map((r) => r.id);
      saveError = 'Could not save the new order — it was reverted. Check the connection and try again.';
      announcement = saveError;
      return false;
    }
    undoStack = [...undoStack.slice(-19), { mobile, ids: previousFull }];
    applyLocal(full, mobile);
    draftIds = targetDraft;
    saveError = null;
    return true;
  }

  function enterArrange() {
    if (integrations.length === 0) return;
    entryMobile = isMobile;
    sessionSnapshot = currentFullIds(isMobile);
    undoStack = [];
    saveError = null;
    draftIds = visibleInOrder(integrations, isMobile).map((r) => r.id);
    arranging = true;
    announcement =
      'Arrange mode. Drag a card by its grip handle, or use its Move up and Move down buttons. ' +
      'On the grip, press Space to pick a card up, arrow keys to move it, Space again to drop, Escape to cancel.';
  }

  async function exitArrange(restoreSession: boolean) {
    cancelActiveDragOrPickup();
    const mobile = entryMobile;
    const snapshot = sessionSnapshot;
    arranging = false;
    pickedId = null;
    pickupDraft = null;
    let restoreFailed = false;
    // Skip the write when nothing actually moved: persisting an untouched
    // snapshot would stamp custom mobile ranks onto a follow-desktop board.
    if (restoreSession && snapshot && !sameIds(currentFullIds(mobile), snapshot)) {
      if (await persist(snapshot, mobile)) {
        applyLocal(snapshot, mobile);
        saveError = null;
      } else {
        restoreFailed = true;
        saveError = 'Could not restore the previous order — the saved order was kept.';
      }
    }
    sessionSnapshot = null;
    undoStack = [];
    announcement = restoreFailed
      ? saveError
      : restoreSession
        ? 'Arranging cancelled. Previous order restored.'
        : 'Arranging done.';
    await tick();
    document.querySelector<HTMLElement>('[data-arrange-toggle]')?.focus({ preventScroll: true });
  }

  function toggleArrange() {
    if (arranging) void exitArrange(false);
    else enterArrange();
  }

  // Crossing the 720px breakpoint mid-session would silently retarget the
  // draft to the other scope; end the session instead (saves already made
  // stay saved in the scope they were made in).
  $effect(() => {
    if (arranging && isMobile !== entryMobile) void exitArrange(false);
  });

  async function undo() {
    const top = undoStack[undoStack.length - 1];
    if (!top) return;
    undoStack = undoStack.slice(0, -1);
    if (await persist(top.ids, top.mobile)) {
      applyLocal(top.ids, top.mobile);
      draftIds = visibleInOrder(integrations, top.mobile).map((r) => r.id);
      saveError = null;
      announcement = 'Undid the last move.';
    } else {
      undoStack = [...undoStack, top];
      saveError = 'Could not undo — the order was kept. Check the connection and try again.';
      announcement = saveError;
    }
  }

  async function resetOrder() {
    const mobile = isMobile;
    if (mobile) {
      // "Use desktop order": clear every custom mobile rank.
      const previousFull = currentFullIds(true);
      try {
        const res = await fetch('/api/integrations/mobile-reset', { method: 'POST' });
        if (!res.ok) throw new Error('reset failed');
      } catch {
        saveError = 'Could not clear the mobile order — it was kept.';
        announcement = saveError;
        return;
      }
      if (hasCustomMobile) undoStack = [...undoStack.slice(-19), { mobile: true, ids: previousFull }];
      integrations = integrations.map((r) => ({ ...r, mobilePosition: null }));
      draftIds = visibleInOrder(integrations, false).map((r) => r.id);
      saveError = null;
      announcement = 'Mobile order cleared. Phones now follow the desktop order.';
      return;
    }
    // Desktop has no second store to clear: reset means back to session start.
    if (!sessionSnapshot) return;
    const target = visibleInOrder(
      withScopeOrder(integrations, sessionSnapshot, false),
      false,
    ).map((r) => r.id);
    if (await commitDraft(target)) announcement = 'Order reset to how it was when arranging started.';
  }

  // --- non-drag moves (buttons) ------------------------------------------

  function moveByButton(id: number, delta: -1 | 1) {
    const target = moveIdBy(draftIds, id, delta);
    if (sameIds(target, draftIds)) return;
    void commitDraft(target).then((ok) => {
      if (ok) announceMove(id, target);
      void focusHandle(id);
    });
  }

  // --- keyboard pick-up / move / drop -------------------------------------

  async function focusHandle(id: number) {
    await tick();
    document.querySelector<HTMLElement>(`[data-arrange-handle="${id}"]`)?.focus({ preventScroll: true });
  }

  function pickup(id: number) {
    pickedId = id;
    pickupDraft = [...draftIds];
    const idx = draftIds.indexOf(id);
    announcement =
      `${nameOf(id)} picked up at position ${idx + 1} of ${draftIds.length}. ` +
      'Use the arrow keys to move it, Space or Enter to drop, Escape to cancel.';
  }

  function cancelPickup() {
    if (pickupDraft) draftIds = pickupDraft;
    announcement = `${nameOf(pickedId ?? -1)} move cancelled.`;
    pickedId = null;
    pickupDraft = null;
  }

  function dropPickup() {
    const id = pickedId;
    if (id === null) return;
    pickedId = null;
    pickupDraft = null;
    void commitDraft(draftIds).then((ok) => {
      if (ok) announceMove(id, draftIds);
      void focusHandle(id);
    });
  }

  function onHandleKeydown(e: KeyboardEvent, id: number) {
    if (!arranging) return;
    if (e.key === ' ' || e.key === 'Enter') {
      e.preventDefault();
      if (pickedId === id) dropPickup();
      else if (pickedId === null) pickup(id);
      return;
    }
    if (pickedId !== id) return;
    let delta: number | null = null;
    if (e.key === 'ArrowDown' || e.key === 'ArrowRight') delta = 1;
    else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') delta = -1;
    else if (e.key === 'Home') {
      e.preventDefault();
      draftIds = moveIdTo(draftIds, id, 0);
      announceMove(id, draftIds);
      return;
    } else if (e.key === 'End') {
      e.preventDefault();
      draftIds = moveIdTo(draftIds, id, draftIds.length - 1);
      announceMove(id, draftIds);
      return;
    }
    if (delta !== null) {
      e.preventDefault();
      draftIds = moveIdBy(draftIds, id, delta);
      announceMove(id, draftIds);
    }
  }

  // --- pointer drag (grip handle only) ------------------------------------
  // shortcut: autoscroll only advances on pointermove events, <when to upgrade> if a stationary hold at the edge feels stuck on touch.

  function removeGhost() {
    ghost?.remove();
    ghost = null;
  }

  // Drag tracking lives on window, not the handle: FLIP moves the handle's
  // slot mid-drag, which can drop pointer capture before pointerup arrives.
  function onDragWindowMove(e: PointerEvent) {
    onHandlePointerMove(e);
  }
  function onDragWindowUp() {
    endDrag(true);
  }
  function onDragWindowCancel() {
    endDrag(false);
  }
  function removeDragListeners() {
    window.removeEventListener('pointermove', onDragWindowMove);
    window.removeEventListener('pointerup', onDragWindowUp);
    window.removeEventListener('pointercancel', onDragWindowCancel);
  }

  function endDrag(commit: boolean) {
    const id = dragId;
    const start = dragStartDraft;
    dragId = null;
    dragStartDraft = null;
    removeDragListeners();
    removeGhost();
    if (id === null || start === null) return;
    if (!commit) {
      draftIds = start;
      announcement = `${nameOf(id)} move cancelled.`;
      void focusHandle(id);
      return;
    }
    if (sameIds(draftIds, start)) return;
    void commitDraft(draftIds).then((ok) => {
      if (ok) announceMove(id, draftIds);
      void focusHandle(id);
    });
  }

  function cancelActiveDragOrPickup() {
    if (dragId !== null) endDrag(false);
    else if (pickedId !== null) cancelPickup();
  }

  function onHandlePointerDown(e: PointerEvent, id: number) {
    if (!arranging || pickedId !== null || dragId !== null) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const handle = e.currentTarget as HTMLElement;
    const slot = handle.closest<HTMLElement>('.widget-slot');
    const card = slot?.querySelector(':scope > .widget-inert')?.firstElementChild as HTMLElement | null;
    if (!slot || !card) return;
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    const rect = slot.getBoundingClientRect();
    dragOffset = { x: e.clientX - rect.left, y: e.clientY - rect.top };
    dragStartDraft = [...draftIds];
    dragId = id;
    ghost = card.cloneNode(true) as HTMLElement;
    ghost.classList.add('drag-ghost');
    ghost.style.width = `${rect.width}px`;
    ghost.style.margin = '0';
    ghost.style.transform = `translate3d(${rect.left}px, ${rect.top}px, 0) scale(1.02)`;
    document.body.append(ghost);
    announcement = `${nameOf(id)} picked up.`;
    window.addEventListener('pointermove', onDragWindowMove);
    window.addEventListener('pointerup', onDragWindowUp);
    window.addEventListener('pointercancel', onDragWindowCancel);
  }

  function onHandlePointerMove(e: PointerEvent) {
    if (dragId === null || !ghost) return;
    ghost.style.transform =
      `translate3d(${e.clientX - dragOffset.x}px, ${e.clientY - dragOffset.y}px, 0) scale(1.02)`;
    // Autoscroll near the viewport edges while dragging.
    if (e.clientY < 72) window.scrollBy(0, -16);
    else if (e.clientY > window.innerHeight - 72) window.scrollBy(0, 16);

    const hit = document
      .elementsFromPoint(e.clientX, e.clientY)
      .map((el) => el.closest<HTMLElement>('.widget-slot'))
      .find((el) => el !== null && Number(el.dataset.widgetId) !== dragId);
    if (!hit) return;
    const targetId = Number(hit.dataset.widgetId);
    if (!draftIds.includes(targetId)) return;
    const rect = hit.getBoundingClientRect();
    const without = draftIds.filter((v) => v !== dragId);
    const at = insertionIndexWithout(without, targetId, e.clientY, { top: rect.top, height: rect.height });
    if (at < 0) return;
    const next = [...without];
    next.splice(at, 0, dragId);
    if (!sameIds(next, draftIds)) draftIds = next;
  }

  function onWindowKeydown(e: KeyboardEvent) {
    if (e.key !== 'Escape') return;
    if (document.querySelector('dialog[open]')) return; // let the dialog own Escape
    if (dragId !== null || pickedId !== null) {
      e.preventDefault();
      const pid = pickedId;
      cancelActiveDragOrPickup();
      if (pid !== null) void focusHandle(pid);
    } else if (arranging) {
      e.preventDefault();
      void exitArrange(false);
    }
  }

  onMount(() => {
    void fetch('/api/integrations')
      .then((res) => (res.ok ? res.json() : []))
      .then((rows: IntegrationRow[]) => {
        integrations = rows;
      });
    const cleanupStream = initStream();
    const mq = matchMedia(MOBILE_QUERY);
    const onChange = (ev: MediaQueryListEvent) => {
      isMobile = ev.matches;
    };
    mq.addEventListener('change', onChange);
    return () => {
      cleanupStream();
      mq.removeEventListener('change', onChange);
      removeDragListeners();
      removeGhost();
    };
  });
</script>

<svelte:window onkeydown={onWindowKeydown} />

<Header {config} {integrations} {arranging} onToggleArrange={toggleArrange} />

<main class="page">
  {#if arranging}
    <div class="arrange-bar" role="region" aria-label="Arrange widgets">
      <p id="arrange-help" class="arrange-help">
        <strong>Arranging {isMobile ? 'the phone layout' : 'the desktop layout'}.</strong>
        Drag a card by its grip, or use its Move up / Move down buttons. Changes save immediately.
        On a grip: Space picks a card up, arrow keys move it, Space drops, Escape cancels.
        {#if isMobile}
          Phone order is stored separately — the desktop order does not change.
        {/if}
      </p>
      {#if saveError}
        <p class="arrange-error" role="alert">{saveError}</p>
      {/if}
      <div class="arrange-actions">
        <button type="button" class="arrange-action" onclick={undo} disabled={undoStack.length === 0}>
          <Undo2 size={16} /> Undo
        </button>
        <button
          type="button"
          class="arrange-action"
          onclick={resetOrder}
          disabled={isMobile ? !hasCustomMobile : sessionSnapshot === null || sameIds(currentFullIds(false), sessionSnapshot)}
        >
          <RotateCcw size={16} /> {isMobile ? 'Use desktop order' : 'Reset order'}
        </button>
        <button type="button" class="arrange-action" onclick={() => void exitArrange(true)}>
          <X size={16} /> Cancel
        </button>
        <button type="button" class="arrange-action primary" onclick={() => void exitArrange(false)}>
          <Check size={16} /> Done
        </button>
      </div>
    </div>
  {/if}

  <div class="grid" class:arranging>
    {#each displayed as integration, i (integration.id)}
      <div
        class="widget-slot"
        data-widget-id={integration.id}
        class:drag-source={dragId === integration.id}
        class:picked={pickedId === integration.id}
        animate:flip={{ duration: motionMs(180) }}
      >
        <div class="widget-inert" inert={arranging}>
          <WidgetHost {integration} />
        </div>
        {#if arranging}
          <div class="arrange-controls">
            <button
              type="button"
              class="arrange-btn handle"
              data-arrange-handle={integration.id}
              aria-label={`Reorder ${integration.name}`}
              aria-grabbed={pickedId === integration.id || dragId === integration.id}
              aria-describedby="arrange-help"
              title="Drag to reorder, or press Space and use the arrow keys"
              onpointerdown={(e) => onHandlePointerDown(e, integration.id)}
              onkeydown={(e) => onHandleKeydown(e, integration.id)}
            >
              <GripVertical size={18} />
            </button>
            <span class="arrange-pos" aria-hidden="true">{i + 1} of {displayed.length}</span>
            <span class="arrange-spacer"></span>
            <button
              type="button"
              class="arrange-btn"
              aria-label={`Move ${integration.name} up`}
              title={`Move ${integration.name} up`}
              disabled={i === 0}
              onclick={() => moveByButton(integration.id, -1)}
            >
              <ChevronUp size={18} />
            </button>
            <button
              type="button"
              class="arrange-btn"
              aria-label={`Move ${integration.name} down`}
              title={`Move ${integration.name} down`}
              disabled={i === displayed.length - 1}
              onclick={() => moveByButton(integration.id, 1)}
            >
              <ChevronDown size={18} />
            </button>
          </div>
        {/if}
      </div>
    {/each}
  </div>

  {#if arranging}
    <div class="arrange-floating">
      <button
        type="button"
        class="arrange-action primary"
        aria-label="Done arranging widgets"
        onclick={() => void exitArrange(false)}
      >
        <Check size={16} /> Done
      </button>
    </div>
  {/if}

  <div class="sr-only" aria-live="polite">{announcement}</div>
</main>

<style>
  .widget-slot {
    position: relative;
  }

  /* In arrange mode the controls bar owns the top strip of each card, so
     card content drops below it instead of showing through the glass. */
  .arranging .widget-inert :global(.card) {
    padding-top: 76px;
  }

  .widget-slot.picked {
    outline: 2px solid var(--accent);
    outline-offset: 3px;
    border-radius: var(--radius);
  }

  .widget-slot.drag-source > .widget-inert {
    opacity: 0.35;
  }

  .widget-slot.drag-source > .widget-inert :global(.card) {
    outline: 2px dashed var(--accent);
    outline-offset: -2px;
  }

  .arrange-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px 16px;
    background: var(--glass);
    -webkit-backdrop-filter: var(--blur);
    backdrop-filter: var(--blur);
    border: 1px solid var(--glass-brd);
    border-radius: var(--radius);
    box-shadow: var(--shadow);
    padding: 12px 16px;
    margin-bottom: 20px;
  }

  .arrange-help {
    flex: 1 1 320px;
    font-size: 0.88rem;
    color: var(--ink-dim);
  }

  .arrange-help strong {
    color: var(--ink);
  }

  .arrange-error {
    flex-basis: 100%;
    color: var(--down);
    font-size: 0.85rem;
    font-weight: 600;
  }

  .arrange-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    margin-left: auto;
  }

  .arrange-action {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    min-height: 44px;
    padding: 8px 16px;
    border-radius: var(--pill);
    border: 1px solid var(--glass-brd);
    background: var(--glass-2);
    color: var(--ink);
    font: 700 0.85rem var(--font);
    cursor: pointer;
  }

  .arrange-action:hover:not(:disabled) {
    border-color: var(--accent);
    color: var(--accent-ink);
  }

  .arrange-action:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  .arrange-action.primary {
    background: var(--accent);
    border-color: var(--accent);
    color: #fff;
  }

  .arrange-action.primary:hover {
    color: #fff;
    filter: brightness(1.06);
  }

  .arrange-controls {
    position: absolute;
    top: 10px;
    left: 10px;
    right: 10px;
    z-index: 5;
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 4px;
    border-radius: var(--radius-sm);
    border: 1px solid var(--glass-brd);
    background: color-mix(in srgb, var(--glass) 78%, var(--surface-2));
    -webkit-backdrop-filter: var(--blur);
    backdrop-filter: var(--blur);
    box-shadow: var(--shadow);
    pointer-events: none;
  }

  .arrange-btn {
    pointer-events: auto;
    flex: none;
    width: 44px;
    height: 44px;
    display: grid;
    place-items: center;
    border-radius: 10px;
    border: 1px solid var(--glass-brd);
    background: var(--surface-2);
    color: var(--ink);
    cursor: pointer;
  }

  .arrange-btn:hover:not(:disabled) {
    border-color: var(--accent);
    color: var(--accent-ink);
  }

  .arrange-btn:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }

  .arrange-btn.handle {
    cursor: grab;
    touch-action: none;
    user-select: none;
    -webkit-user-select: none;
  }

  .arrange-btn.handle:active {
    cursor: grabbing;
  }

  .arrange-btn.handle[aria-grabbed='true'] {
    background: var(--accent);
    border-color: var(--accent);
    color: #fff;
  }

  .arrange-pos {
    font-size: 0.78rem;
    font-weight: 700;
    color: var(--ink-dim);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
    padding: 0 2px;
  }

  .arrange-spacer {
    flex: 1;
  }

  .arrange-floating {
    position: fixed;
    right: 16px;
    bottom: calc(16px + env(safe-area-inset-bottom, 0px));
    z-index: 30;
  }

  @media (max-width: 720px) {
    .arrange-bar {
      padding: 12px;
    }
    .arrange-actions {
      margin-left: 0;
      width: 100%;
    }
    .arrange-action {
      flex: 1;
    }
  }
</style>
