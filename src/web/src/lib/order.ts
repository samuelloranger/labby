/**
 * Widget ordering helpers shared by the dashboard arrange mode and the
 * Settings mobile-order editor.
 *
 * Two orders exist per integration:
 * - desktop `position` — the order at >720px (multi-column masonry);
 * - `mobilePosition` — an optional phone-only order (single column ≤720px).
 *   `null` means "follow desktop"; a saved mobile order assigns a rank to
 *   every row, and rows created afterwards (still `null`) append at the end.
 *   That keeps a customized mobile order untouched by desktop reorders and
 *   by integrations added later, with no partial-order state to corrupt.
 *
 * Pure functions only — the server mirrors the same merge rules in db.ts
 * (`reorderMobileIntegrations`) and both sides are unit-tested.
 */

export type OrderableRow = {
  id: number;
  enabled: boolean;
  position: number;
  mobilePosition?: number | null;
};

export function byDesktop<T extends OrderableRow>(a: T, b: T): number {
  return a.position - b.position || a.id - b.id;
}

export function sortDesktop<T extends OrderableRow>(rows: readonly T[]): T[] {
  return [...rows].sort(byDesktop);
}

/**
 * Phone order: rows with a custom mobile rank first (by rank, then desktop
 * position as tie-break), then rows still following desktop (by desktop
 * position). With no custom ranks anywhere this is exactly the desktop order.
 */
export function resolveMobileOrder<T extends OrderableRow>(rows: readonly T[]): T[] {
  const custom: T[] = [];
  const inherited: T[] = [];
  for (const row of rows) ((row.mobilePosition ?? null) === null ? inherited : custom).push(row);
  custom.sort((a, b) => (a.mobilePosition ?? 0) - (b.mobilePosition ?? 0) || byDesktop(a, b));
  inherited.sort(byDesktop);
  return [...custom, ...inherited];
}

/** Effective visible (enabled) rows for the current viewport tier. */
export function visibleInOrder<T extends OrderableRow>(rows: readonly T[], isMobile: boolean): T[] {
  return (isMobile ? resolveMobileOrder(rows) : sortDesktop(rows)).filter((r) => r.enabled);
}

/**
 * Full id list for a scope after the visible (enabled) widgets were reordered
 * on the dashboard. Disabled rows keep their exact slots — only the enabled
 * subsequence is replaced — so hiding an integration never disturbs the
 * relative order of the ones left behind. Enabled rows missing from the
 * draft (added mid-session) keep their scope place at the end of the queue.
 */
export function mergeVisibleOrder<T extends OrderableRow>(
  allInScopeOrder: readonly T[],
  visibleDraftIds: readonly number[],
): number[] {
  const known = new Set(allInScopeOrder.map((r) => r.id));
  const queued = new Set<number>();
  const enabledQueue: number[] = [];
  for (const id of visibleDraftIds) {
    const row = allInScopeOrder.find((r) => r.id === id);
    if (row?.enabled && known.has(id) && !queued.has(id)) {
      queued.add(id);
      enabledQueue.push(id);
    }
  }
  for (const row of allInScopeOrder) {
    if (row.enabled && !queued.has(row.id)) enabledQueue.push(row.id);
  }
  let nextEnabled = 0;
  return allInScopeOrder.map((row) => (row.enabled ? enabledQueue[nextEnabled++] : row.id));
}

/** Full id list (all rows, scope order) with enabled rows replaced by the draft. */
export function fullOrderForScope<T extends OrderableRow>(
  rows: readonly T[],
  isMobile: boolean,
  visibleDraftIds: readonly number[],
): number[] {
  const all = isMobile ? resolveMobileOrder(rows) : sortDesktop(rows);
  return mergeVisibleOrder(all, visibleDraftIds);
}

export function clampIndex(index: number, length: number): number {
  return Math.max(0, Math.min(length - 1, index));
}

/** Move `id` to `toIndex` (0-based, clamped). Returns a new array. */
export function moveIdTo(ids: readonly number[], id: number, toIndex: number): number[] {
  const from = ids.indexOf(id);
  if (from < 0) return [...ids];
  const next = [...ids];
  next.splice(from, 1);
  next.splice(clampIndex(toIndex, ids.length), 0, id);
  return next;
}

/** Move `id` by `delta` slots (negative = earlier). Returns a new array. */
export function moveIdBy(ids: readonly number[], id: number, delta: number): number[] {
  const from = ids.indexOf(id);
  if (from < 0) return [...ids];
  return moveIdTo(ids, id, from + delta);
}

export type SlotRect = { top: number; height: number };
export type SlotBox = SlotRect & { id: number; left: number; width: number };

/**
 * Card a pointer is aiming at: the column nearest to it, then the nearest card
 * in that column. Pointing into a gutter or below a short column therefore
 * still resolves to a card instead of doing nothing.
 */
export function slotAt(boxes: readonly SlotBox[], x: number, y: number): SlotBox | null {
  const gap = (v: number, start: number, size: number) => Math.max(start - v, 0, v - start - size);
  let best: SlotBox | null = null;
  let bestX = Number.POSITIVE_INFINITY;
  let bestY = Number.POSITIVE_INFINITY;
  for (const box of boxes) {
    const dx = gap(x, box.left, box.width);
    const dy = gap(y, box.top, box.height);
    if (dx < bestX - 1 || (dx < bestX + 1 && dy < bestY)) {
      best = box;
      bestX = dx;
      bestY = dy;
    }
  }
  return best;
}

/** Autoscroll speed in px per frame: 0 outside the edge zones, faster nearer the edge. */
export function edgeScrollSpeed(y: number, viewportHeight: number, zone = 96, max = 18): number {
  const depth = y < zone ? y - zone : Math.max(0, y - (viewportHeight - zone));
  return Math.round((Math.max(-zone, Math.min(zone, depth)) / zone) * max);
}

/**
 * Insertion index (in the array without the dragged id) for a pointer over a
 * target card: before the target when the pointer is in its top half, after
 * it in the bottom half. Within one masonry column that is the reading
 * direction; the card under the pointer is always in the pointer's column.
 */
export function insertionIndexWithout(
  idsWithoutDragged: readonly number[],
  targetId: number,
  pointerY: number,
  target: SlotRect,
): number {
  const targetIndex = idsWithoutDragged.indexOf(targetId);
  if (targetIndex < 0) return -1;
  return pointerY >= target.top + target.height / 2 ? targetIndex + 1 : targetIndex;
}

/**
 * Apply a saved full order to local rows (optimistic state after a successful
 * reorder POST): desktop scope rewrites `position`, mobile rewrites
 * `mobilePosition`. Ids absent from the order are left untouched.
 */
export function withScopeOrder<T extends OrderableRow>(
  rows: readonly T[],
  orderedIds: readonly number[],
  isMobile: boolean,
): T[] {
  const rank = new Map(orderedIds.map((id, i) => [id, i]));
  return rows.map((row) => {
    const r = rank.get(row.id);
    if (r === undefined) return row;
    return isMobile ? { ...row, mobilePosition: r } : { ...row, position: r };
  });
}
