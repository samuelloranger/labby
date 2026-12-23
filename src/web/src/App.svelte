<script lang="ts">
  import WidgetHost from './components/WidgetHost.svelte';
  import Header from './components/Header.svelte';
  import { initStream } from '$lib/stores';
  import type { Dashboard, IntegrationRow } from '$lib/types';
  import {
    edgeScrollSpeed,
    fullOrderForScope,
    insertionIndexWithout,
    moveIdBy,
    moveIdTo,
    resolveMobileOrder,
    slotAt,
    sortDesktop,
    visibleInOrder,
    withScopeOrder,
  } from '$lib/order';
  import { createOrderSaver, postOrder } from '$lib/order-saver';
  import { captureSlots, EASE, playSlots, restingBox, restingBoxes } from '$lib/slot-motion';
  import { motionMs } from '$lib/motion';
  import { onMount, tick, untrack } from 'svelte';
  import { fade } from 'svelte/transition';
  import { Check, ChevronDown, ChevronUp, GripVertical, RotateCcw, Undo2, X } from '@lucide/svelte';

  let { config }: { config: Dashboard } = $props();

  const MOBILE_QUERY = '(max-width: 720px)';
  const UNDO_LIMIT = 20;

  /** A saved order: every row id, or null for "phones follow the desktop". */
  type Order = number[] | null;

  let integrations = $state<IntegrationRow[]>([]);
  let isMobile = $state(typeof matchMedia === 'function' ? matchMedia(MOBILE_QUERY).matches : false);

  // --- arrange mode state -------------------------------------------------
  let arranging = $state(false);
  /** Which order this session edits; fixed at entry. */
  let sessionMobile = $state(false);
  let sessionStart = $state<Order>(null);
  let undoStack = $state<Order[]>([]);
  let announcement = $state('');
  let saveError = $state<string | null>(null);
  /** Cards have been able to move: their entrance animations must not replay. */
  let settled = $state(false);

  /** Unsaved order shown while a card is held (pointer or keyboard). */
  let preview = $state<number[] | null>(null);
  let pickedId = $state<number | null>(null);
  let dragId = $state<number | null>(null);
  /** Card whose ghost is still gliding into its slot after a drop. */
  let landingId = $state<number | null>(null);

  let grid = $state<HTMLElement | null>(null);
  /** Card that travels above the others in the next reorder. */
  let leadId: number | null = null;

  const byId = $derived(new Map(integrations.map((r) => [r.id, r])));
  const displayed = $derived(
    preview
      ? preview.flatMap((id) => byId.get(id) ?? [])
      : visibleInOrder(integrations, isMobile),
  );
  const ids = $derived(displayed.map((r) => r.id));
  const hasCustomMobile = $derived(integrations.some((r) => (r.mobilePosition ?? null) !== null));
  const sessionChanged = $derived(!sameOrder(orderOf(sessionMobile), sessionStart));

  function nameOf(id: number): string {
    return byId.get(id)?.name ?? 'Widget';
  }

  function sameOrder(a: Order, b: Order): boolean {
    return a === b || (a !== null && b !== null && a.join() === b.join());
  }

  function announceMove(id: number) {
    announcement = `${nameOf(id)} moved to position ${ids.indexOf(id) + 1} of ${ids.length}`;
  }

  // --- card motion --------------------------------------------------------
  // The pre-effect sees the DOM just before it changes, the effect just after.
  const layoutKey = $derived(`${arranging}|${ids.join()}`);
  let before: Map<string, DOMRect> | null = null;
  $effect.pre(() => {
    void layoutKey;
    untrack(() => {
      before = grid ? captureSlots(grid) : null;
    });
  });
  $effect(() => {
    void layoutKey;
    untrack(() => {
      if (grid && before) playSlots(grid, before, leadId);
      before = null;
      leadId = null;
    });
  });

  // --- saving -------------------------------------------------------------
  // Orders apply on screen at once and save in the background, so quick
  // successive moves build on each other instead of on the last response.

  function orderOf(mobile: boolean): Order {
    if (mobile && !hasCustomMobile) return null;
    return (mobile ? resolveMobileOrder(integrations) : sortDesktop(integrations)).map((r) => r.id);
  }

  function showOrder(order: Order, mobile: boolean) {
    integrations =
      order === null
        ? integrations.map((r) => ({ ...r, mobilePosition: null }))
        : withScopeOrder(integrations, order, mobile);
  }

  type Snapshot = { order: Order; undo: Order[] };

  function saverFor(mobile: boolean) {
    return createOrderSaver<Snapshot>({
      save: ({ order }) => postOrder(order, mobile),
      revert: ({ order, undo }) => {
        showOrder(order, mobile);
        undoStack = undo;
        saveError =
          'Could not save the new order, so the last saved order is back. Check the connection and try again.';
        announcement = saveError;
      },
    });
  }
  const savers = { desktop: saverFor(false), mobile: saverFor(true) };

  function setOrder(order: Order, undo: Order[]) {
    const previous = { order: orderOf(sessionMobile), undo: undoStack };
    showOrder(order, sessionMobile);
    undoStack = undo;
    saveError = null;
    savers[sessionMobile ? 'mobile' : 'desktop'].push({ order, undo }, previous);
  }

  function withUndo(): Order[] {
    return [...undoStack, orderOf(sessionMobile)].slice(-UNDO_LIMIT);
  }

  /** Save a new order of the visible cards. */
  function commit(visibleIds: number[]) {
    const current = visibleInOrder(integrations, sessionMobile).map((r) => r.id);
    if (!sameOrder(current, visibleIds)) {
      setOrder(fullOrderForScope(integrations, sessionMobile, visibleIds), withUndo());
    }
  }

  // --- session ------------------------------------------------------------

  function enterArrange() {
    if (integrations.length === 0) return;
    sessionMobile = isMobile;
    sessionStart = orderOf(isMobile);
    undoStack = [];
    saveError = null;
    settled = true;
    arranging = true;
    announcement =
      'Arrange mode. Drag a card by its grip handle, or use its Move up and Move down buttons. ' +
      'On the grip, press Space to pick a card up, arrow keys to move it, Space again to drop, Escape to cancel.';
  }

  async function exitArrange(restore: boolean) {
    release();
    const restored = restore && sessionChanged;
    if (restored) setOrder(sessionStart, []);
    arranging = false;
    undoStack = [];
    announcement = restored
      ? 'Arranging cancelled. Previous order restored.'
      : restore
        ? 'Arranging cancelled.'
        : 'Arranging done.';
    await tick();
    document.querySelector<HTMLElement>('[data-arrange-toggle]')?.focus({ preventScroll: true });
  }

  function toggleArrange() {
    if (arranging) void exitArrange(false);
    else enterArrange();
  }

  // Crossing the 720px breakpoint mid-session would silently retarget it to
  // the other order; end the session instead (what was saved stays saved).
  $effect(() => {
    if (arranging && isMobile !== sessionMobile) untrack(() => void exitArrange(false));
  });

  function undo() {
    release();
    if (undoStack.length === 0) return;
    setOrder(undoStack[undoStack.length - 1], undoStack.slice(0, -1));
    announcement = 'Undid the last move.';
  }

  function resetOrder() {
    release();
    // Desktop has no second order to fall back to: reset goes to session start.
    setOrder(sessionMobile ? null : sessionStart, withUndo());
    announcement = sessionMobile
      ? 'Mobile order cleared. Phones now follow the desktop order.'
      : 'Order reset to how it was when arranging started.';
  }

  /** Put back a card that is still held, without saving. */
  function release() {
    if (dragId !== null) endDrag(false);
    else if (pickedId !== null) cancelPickup();
  }

  function slotOf(id: number): HTMLElement | null {
    return grid?.querySelector<HTMLElement>(`[data-widget-id="${id}"]`) ?? null;
  }

  /** Moving a card in the DOM drops focus: put it back on one of its controls. */
  async function refocus(id: number, control: 'grip' | 'up' | 'down' = 'grip') {
    await tick();
    const slot = slotOf(id);
    const wanted = slot?.querySelector<HTMLButtonElement>(`[data-control="${control}"]`);
    const target = wanted?.disabled ? slot?.querySelector<HTMLButtonElement>('[data-control="grip"]') : wanted;
    target?.focus({ preventScroll: true });
  }

  /** Bottom edge of the sticky header, which wraps to several rows on a phone. */
  function headerBottom(): number {
    return document.querySelector('header.top')?.getBoundingClientRect().bottom ?? 0;
  }

  /** After a button or keyboard move: keep focus, and scroll the card's resting place into view. */
  async function follow(id: number, control: 'grip' | 'up' | 'down' = 'grip') {
    await refocus(id, control);
    const slot = slotOf(id);
    if (!slot) return;
    const box = restingBox(slot);
    const top = headerBottom() + 16;
    const overflow = box.top + box.height + 24 - window.innerHeight;
    const by = box.top < top ? box.top - top : overflow > 0 ? Math.min(overflow, box.top - top) : 0;
    if (by !== 0) window.scrollBy({ top: by, behavior: motionMs(1) ? 'smooth' : 'auto' });
  }

  // --- buttons ------------------------------------------------------------

  function moveByButton(id: number, delta: -1 | 1) {
    if (!arranging) return;
    release();
    leadId = id;
    commit(moveIdBy(ids, id, delta));
    announceMove(id);
    void follow(id, delta < 0 ? 'up' : 'down');
  }

  // --- keyboard pick-up / move / drop -------------------------------------

  function pickup(id: number) {
    pickedId = id;
    preview = ids;
    announcement =
      `${nameOf(id)} picked up at position ${ids.indexOf(id) + 1} of ${ids.length}. ` +
      'Use the arrow keys to move it, Space or Enter to drop, Escape to cancel.';
  }

  function cancelPickup() {
    if (pickedId === null) return;
    leadId = pickedId;
    announcement = `${nameOf(pickedId)} move cancelled.`;
    pickedId = null;
    preview = null;
  }

  function dropPickup(id: number) {
    commit(ids);
    pickedId = null;
    preview = null;
    announceMove(id);
    void follow(id);
  }

  function onGripKeydown(e: KeyboardEvent, id: number) {
    if (!arranging || dragId !== null) return;
    if (e.key === ' ' || e.key === 'Enter') {
      e.preventDefault();
      if (e.repeat) return;
      if (pickedId === id) dropPickup(id);
      else pickup(id);
      return;
    }
    if (pickedId !== id) return;
    const from = ids.indexOf(id);
    const targets: Record<string, number> = {
      ArrowDown: from + 1,
      ArrowRight: from + 1,
      ArrowUp: from - 1,
      ArrowLeft: from - 1,
      Home: 0,
      End: ids.length - 1,
    };
    const to = targets[e.key];
    if (to === undefined) return;
    e.preventDefault();
    leadId = id;
    preview = moveIdTo(ids, id, to);
    announceMove(id);
    void follow(id);
  }

  // Leaving the grip puts the card back. A move also blurs it for an instant
  // (the node is re-inserted), so look again once focus has been restored.
  function onGripBlur(e: FocusEvent, id: number) {
    const grip = e.currentTarget;
    requestAnimationFrame(() => {
      if (pickedId === id && document.activeElement !== grip) cancelPickup();
    });
  }

  // --- pointer drag (grip only) -------------------------------------------
  // A copy of the card follows the pointer while the real one marks the slot
  // it would land in. Only the drop saves.

  const GHOST_SCALE = 1.02;
  let ghost: HTMLElement | null = null;
  let pointer = { id: -1, x: 0, y: 0 };
  let grab = { x: 0, y: 0 };
  let lastSwap = { x: 0, y: 0 };
  let dragMoved = false;
  let frame = 0;

  const ghostAt = () => `${pointer.x - grab.x}px ${pointer.y - grab.y}px`;

  function removeGhost() {
    ghost?.remove();
    ghost = null;
    landingId = null;
  }

  function onGripPointerDown(e: PointerEvent, id: number) {
    if (!arranging || !grid || dragId !== null || !e.isPrimary || e.button !== 0) return;
    const slot = slotOf(id);
    if (!slot) return;
    e.preventDefault();
    release();
    removeGhost();

    // The grid holds the capture: the grip itself moves in the DOM mid-drag,
    // which would silently drop it along with the final pointerup.
    grid.setPointerCapture(e.pointerId);
    const box = restingBox(slot);
    pointer = { id: e.pointerId, x: e.clientX, y: e.clientY };
    grab = { x: e.clientX - box.left, y: e.clientY - box.top };
    lastSwap = { x: e.clientX, y: e.clientY };

    ghost = slot.cloneNode(true) as HTMLElement;
    ghost.classList.remove('placeholder');
    ghost.classList.add('drag-ghost');
    ghost.removeAttribute('data-widget-id');
    ghost.inert = true;
    ghost.setAttribute('aria-hidden', 'true');
    ghost.style.width = `${box.width}px`;
    ghost.style.transformOrigin = `${grab.x}px ${grab.y}px`;
    ghost.style.translate = ghostAt();
    ghost.style.scale = String(motionMs(1) ? GHOST_SCALE : 1);
    document.body.append(ghost);
    ghost.animate([{ scale: '1' }, {}], { duration: motionMs(160), easing: EASE });

    preview = ids;
    dragId = id;
    dragMoved = false;
    announcement = `${nameOf(id)} picked up.`;
    slot.querySelector<HTMLElement>('[data-control="grip"]')?.focus({ preventScroll: true });
    frame = requestAnimationFrame(onDragFrame);
  }

  function onDragMove(e: PointerEvent) {
    if (dragId === null || e.pointerId !== pointer.id) return;
    pointer = { id: e.pointerId, x: e.clientX, y: e.clientY };
    dragMoved = true;
  }

  function onDragUp(e: PointerEvent) {
    if (dragId === null || e.pointerId !== pointer.id) return;
    pointer = { id: e.pointerId, x: e.clientX, y: e.clientY };
    if (dragMoved) reorderUnderPointer();
    endDrag(true);
  }

  function onDragCancel(e: PointerEvent) {
    if (e.pointerId === pointer.id) endDrag(false);
  }

  /** Once per frame: autoscroll at the edges (also while held still), then reorder. */
  function onDragFrame() {
    if (dragId === null || !ghost) return;
    const top = headerBottom();
    const speed = edgeScrollSpeed(pointer.y - top, window.innerHeight - top);
    const scrollBefore = window.scrollY;
    // Only once the pointer has moved: grabbing a card near an edge is not a request to scroll.
    if (speed !== 0 && dragMoved) window.scrollBy(0, speed);
    const scrolled = window.scrollY - scrollBefore;
    lastSwap.y -= scrolled;
    ghost.style.translate = ghostAt();
    if (dragMoved) reorderUnderPointer();
    frame = requestAnimationFrame(onDragFrame);
  }

  function reorderUnderPointer() {
    if (dragId === null || !grid) return;
    // Columns rebalance after every swap and can put another card under a
    // still pointer; without this pause the board would shuffle by itself.
    if (Math.hypot(pointer.x - lastSwap.x, pointer.y - lastSwap.y) < 8) return;
    const target = slotAt(restingBoxes(grid), pointer.x, pointer.y);
    if (!target || target.id === dragId) return;
    const next = ids.filter((id) => id !== dragId);
    const at = insertionIndexWithout(next, target.id, pointer.y, target);
    if (at < 0) return;
    next.splice(at, 0, dragId);
    if (sameOrder(next, ids)) return;
    lastSwap = { x: pointer.x, y: pointer.y };
    preview = next;
  }

  function endDrag(save: boolean) {
    const id = dragId;
    if (id === null) return;
    cancelAnimationFrame(frame);
    if (grid?.hasPointerCapture(pointer.id)) grid.releasePointerCapture(pointer.id);
    if (save) commit(ids);
    dragId = null;
    preview = null;
    if (save) announceMove(id);
    else announcement = `${nameOf(id)} move cancelled.`;
    void land(id);
    // No scrolling here: it would move the slot away from the landing ghost.
    if (arranging) void refocus(id);
  }

  /** Glide the ghost into the slot, then hand over to the real card. */
  async function land(id: number) {
    const el = ghost;
    if (!el) return;
    landingId = id;
    await tick();
    const slot = slotOf(id);
    const duration = motionMs(220);
    if (slot && duration > 0 && ghost === el) {
      const box = restingBox(slot);
      await el
        .animate([{}, { translate: `${box.left}px ${box.top}px`, scale: '1' }], {
          duration,
          easing: EASE,
          fill: 'forwards',
        })
        .finished.catch(() => {});
    }
    if (ghost === el) removeGhost(); // else a new drag already replaced it
  }

  function onWindowKeydown(e: KeyboardEvent) {
    if (e.key !== 'Escape' || e.defaultPrevented || !arranging) return;
    if (document.querySelector('dialog[open]')) return; // let the dialog own Escape
    e.preventDefault();
    const picked = pickedId;
    if (picked === null && dragId === null) {
      void exitArrange(false);
      return;
    }
    release();
    if (picked !== null) void follow(picked);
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
      settled = true;
      isMobile = ev.matches;
    };
    mq.addEventListener('change', onChange);
    return () => {
      cleanupStream();
      mq.removeEventListener('change', onChange);
      cancelAnimationFrame(frame);
      removeGhost();
    };
  });
</script>

<svelte:window
  onkeydown={onWindowKeydown}
  onpointermove={onDragMove}
  onpointerup={onDragUp}
  onpointercancel={onDragCancel}
/>

<Header {config} {integrations} {arranging} onToggleArrange={toggleArrange} />

<main class="page" class:arranging-page={arranging}>
  {#if arranging}
    <div class="arrange-bar" role="region" aria-label="Arrange widgets" in:fade={{ duration: 200 }}>
      <p id="arrange-help" class="arrange-help">
        <strong>Arranging {sessionMobile ? 'the phone layout' : 'the desktop layout'}.</strong>
        Drag a card by its grip, or use its Move up / Move down buttons. Changes save immediately.
        <span class="arrange-keys">On a grip: Space picks a card up, arrow keys move it, Space drops, Escape cancels.</span>
        {#if sessionMobile}
          Phone order is stored separately, so the desktop order does not change.
        {/if}
      </p>
      <div class="arrange-actions">
        <button type="button" class="arrange-action" onclick={undo} disabled={undoStack.length === 0}>
          <Undo2 size={16} /> Undo
        </button>
        <button
          type="button"
          class="arrange-action"
          onclick={resetOrder}
          disabled={sessionMobile ? !hasCustomMobile : !sessionChanged}
        >
          <RotateCcw size={16} /> {sessionMobile ? 'Use desktop order' : 'Reset order'}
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

  <!-- Outside the bar: a save can still fail after Done or Cancel closed it. -->
  {#if saveError}
    <div class="arrange-error" role="alert" transition:fade={{ duration: 150 }}>
      <span>{saveError}</span>
      <button type="button" class="arrange-action" onclick={() => (saveError = null)}>Dismiss</button>
    </div>
  {/if}

  <div class="grid" class:arranging class:settled class:dragging={dragId !== null} bind:this={grid}>
    {#each displayed as integration, i (integration.id)}
      <div
        class="widget-slot"
        data-widget-id={integration.id}
        class:arranged={arranging}
        class:placeholder={dragId === integration.id || landingId === integration.id}
        class:picked={pickedId === integration.id}
      >
        <div class="widget-inert" inert={arranging}>
          <WidgetHost {integration} />
        </div>
        {#if arranging}
          <div class="arrange-controls" transition:fade={{ duration: 150 }}>
            <button
              type="button"
              class="arrange-btn handle"
              data-control="grip"
              data-arrange-handle={integration.id}
              aria-label={`Reorder ${integration.name}`}
              aria-pressed={pickedId === integration.id || dragId === integration.id}
              aria-describedby="arrange-help"
              title="Drag to reorder, or press Space and use the arrow keys"
              onpointerdown={(e) => onGripPointerDown(e, integration.id)}
              onkeydown={(e) => onGripKeydown(e, integration.id)}
              onblur={(e) => onGripBlur(e, integration.id)}
            >
              <GripVertical size={18} />
            </button>
            <span class="arrange-name" title={integration.name}>{integration.name}</span>
            <span class="arrange-pos" aria-hidden="true">{i + 1} of {displayed.length}</span>
            <button
              type="button"
              class="arrange-btn"
              data-control="up"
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
              data-control="down"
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
    <div class="arrange-floating" transition:fade={{ duration: 150 }}>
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

  /* The controls take the place of the card's own heading, so entering arrange
     mode changes no card's height and the board keeps its shape. */
  .widget-slot :global(.chead) {
    transition: opacity 0.15s var(--ease);
  }

  .widget-slot.arranged :global(.chead) {
    opacity: 0;
  }

  .widget-slot > .widget-inert {
    transition: opacity 0.15s var(--ease);
  }

  .widget-slot.picked > .widget-inert :global(.card) {
    border-color: var(--accent);
    box-shadow:
      0 0 0 1px var(--accent),
      var(--shadow-hi);
  }

  /* Where the held card will land. */
  .widget-slot.placeholder > * {
    opacity: 0;
  }

  .widget-slot.placeholder::after {
    content: '';
    position: absolute;
    inset: 0;
    border: 2px dashed var(--accent);
    border-radius: var(--radius);
    background: var(--accent-soft);
    pointer-events: none;
  }

  .grid.dragging {
    cursor: grabbing;
    user-select: none;
    -webkit-user-select: none;
  }

  .arranging-page {
    /* Room for the floating Done button under the last card. */
    padding-bottom: 92px;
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
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px 16px;
    margin-bottom: 20px;
    padding: 8px 8px 8px 16px;
    border: 1px solid var(--down);
    border-radius: var(--radius-sm);
    color: var(--down);
    font-size: 0.88rem;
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

  .arrange-action,
  .arrange-btn {
    transition:
      transform 0.15s var(--ease),
      background-color 0.15s var(--ease),
      border-color 0.15s var(--ease),
      color 0.15s var(--ease),
      opacity 0.15s var(--ease);
  }

  .arrange-action:active:not(:disabled),
  .arrange-btn:active:not(:disabled) {
    transform: scale(0.96);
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
    background: var(--accent-soft);
    border-color: var(--accent);
    color: var(--accent-ink);
  }

  .arrange-controls {
    position: absolute;
    top: 8px;
    left: 8px;
    right: 8px;
    z-index: 5;
    display: flex;
    align-items: center;
    gap: 6px;
  }

  :global(:root[data-density='compact']) .arrange-controls {
    top: 4px;
    left: 4px;
    right: 4px;
  }

  .arrange-btn {
    flex: none;
    width: 44px;
    height: 44px;
    display: grid;
    place-items: center;
    border-radius: var(--radius-sm);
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

  .arrange-btn.handle[aria-pressed='true'] {
    background: var(--accent-soft);
    border-color: var(--accent);
    color: var(--accent-ink);
  }

  .arrange-name {
    flex: 1;
    min-width: 0;
    padding-left: 4px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-weight: 700;
  }

  .arrange-pos {
    font-size: 0.78rem;
    font-weight: 700;
    color: var(--ink-dim);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
    padding: 0 2px;
  }

  /* The copy is not re-rendered, so its rank would go stale as it moves. */
  :global(.drag-ghost) .arrange-pos {
    visibility: hidden;
  }

  .arrange-floating {
    position: fixed;
    right: 16px;
    bottom: calc(16px + env(safe-area-inset-bottom, 0px));
    z-index: 30;
  }

  /* It floats over cards, so its tint needs an opaque base. */
  .arrange-floating .arrange-action {
    background:
      linear-gradient(var(--accent-soft), var(--accent-soft)),
      var(--wall);
    box-shadow: var(--shadow);
  }

  @media (max-width: 720px) {
    .arrange-bar {
      padding: 12px;
    }
    /* Still read out through aria-describedby. */
    .arrange-keys {
      display: none;
    }
    .arrange-actions {
      display: grid;
      grid-template-columns: 1fr 1fr;
      margin-left: 0;
      width: 100%;
    }
    .arrange-actions .arrange-action {
      padding-inline: 8px;
    }
  }
</style>
