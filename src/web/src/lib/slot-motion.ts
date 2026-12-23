/**
 * Movement of dashboard cards. One FLIP pass covers every way the board can
 * shift: a reorder, and the arrange bar opening or closing above the grid.
 * Transforms only, through the Web Animations API, so nothing here leaves
 * inline styles behind and every animation can be interrupted mid-flight.
 */
import { motionMs } from './motion';
import type { SlotBox } from './order';

export const EASE = 'cubic-bezier(0.2, 0.7, 0.2, 1)';
const FLIP_ID = 'slot-flip';
const FLIP_MS = 260;

function slotsOf(grid: HTMLElement): HTMLElement[] {
  return [...grid.querySelectorAll<HTMLElement>(':scope > .widget-slot')];
}

/** Where every card is on screen right now, including any running animation. */
export function captureSlots(grid: HTMLElement): Map<string, DOMRect> {
  return new Map(
    slotsOf(grid).map((el) => [el.dataset.widgetId ?? '', el.getBoundingClientRect()]),
  );
}

/** A card's resting box: its on-screen rect with the running FLIP offset removed. */
export function restingBox(el: HTMLElement): SlotBox {
  const rect = el.getBoundingClientRect();
  const { transform } = getComputedStyle(el);
  const offset = transform === 'none' ? { m41: 0, m42: 0 } : new DOMMatrixReadOnly(transform);
  return {
    id: Number(el.dataset.widgetId),
    left: rect.left - offset.m41,
    top: rect.top - offset.m42,
    width: rect.width,
    height: rect.height,
  };
}

export function restingBoxes(grid: HTMLElement): SlotBox[] {
  return slotsOf(grid).map(restingBox);
}

/** Slide cards from their captured place to their new one. `leadId` travels on top. */
export function playSlots(grid: HTMLElement, before: Map<string, DOMRect>, leadId: number | null) {
  const slots = slotsOf(grid);
  for (const el of slots) {
    for (const running of el.getAnimations()) if (running.id === FLIP_ID) running.cancel();
  }
  const duration = motionMs(FLIP_MS);
  if (duration === 0) return;

  // Read every rect before starting any animation: one layout, not one per card.
  const moves = slots.map((el) => ({
    el,
    from: before.get(el.dataset.widgetId ?? ''),
    to: el.getBoundingClientRect(),
  }));
  const onScreen = (r: DOMRect) => r.bottom > 0 && r.top < window.innerHeight;
  for (const { el, from, to } of moves) {
    if (!from || !(onScreen(from) || onScreen(to))) continue;
    const dx = from.left - to.left;
    const dy = from.top - to.top;
    if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue;
    const zIndex = Number(el.dataset.widgetId) === leadId ? 2 : 1;
    el.animate(
      [
        { transform: `translate(${dx}px, ${dy}px)`, zIndex },
        { transform: 'translate(0, 0)', zIndex },
      ],
      { id: FLIP_ID, duration, easing: EASE },
    );
  }
}
