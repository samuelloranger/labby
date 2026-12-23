import { expect, test } from 'bun:test';
import {
  edgeScrollSpeed,
  fullOrderForScope,
  insertionIndexWithout,
  moveIdBy,
  moveIdTo,
  type OrderableRow,
  resolveMobileOrder,
  slotAt,
  visibleInOrder,
  withScopeOrder,
} from './order';

const row = (
  id: number,
  position: number,
  mobilePosition: number | null = null,
  enabled = true,
): OrderableRow => ({
  id,
  position,
  mobilePosition,
  enabled,
});

test('desktop order sorts by position then id', () => {
  const rows = [row(3, 0), row(1, 0), row(2, -1)];
  expect(visibleInOrder(rows, false).map((r) => r.id)).toEqual([2, 1, 3]);
});

test('mobile order falls back to desktop when no custom rank exists', () => {
  const rows = [row(1, 2), row(2, 0), row(3, 1)];
  expect(resolveMobileOrder(rows).map((r) => r.id)).toEqual([2, 3, 1]);
  expect(visibleInOrder(rows, true).map((r) => r.id)).toEqual([2, 3, 1]);
});

test('custom mobile order wins on mobile and never changes desktop order', () => {
  const rows = [row(1, 0, 2), row(2, 1, 0), row(3, 2, 1)];
  expect(resolveMobileOrder(rows).map((r) => r.id)).toEqual([2, 3, 1]);
  expect(visibleInOrder(rows, false).map((r) => r.id)).toEqual([1, 2, 3]);
  // Rewriting desktop ranks leaves the mobile ranks alone, and vice versa.
  const desk = withScopeOrder(rows, [3, 2, 1], false);
  expect(visibleInOrder(desk, true).map((r) => r.id)).toEqual([2, 3, 1]);
  const mob = withScopeOrder(rows, [1, 2, 3], true);
  expect(visibleInOrder(mob, false).map((r) => r.id)).toEqual([1, 2, 3]);
});

test('a newly added row (null mobile rank) appends after a custom mobile order', () => {
  const rows = [row(1, 0, 1), row(2, 1, 0), row(3, 2, null)];
  expect(resolveMobileOrder(rows).map((r) => r.id)).toEqual([2, 1, 3]);
});

test('deleted rows are simply absent from the resolved order', () => {
  const rows = [row(1, 0, 0), row(3, 2, 2)]; // id 2 deleted, ranks keep their gap
  expect(resolveMobileOrder(rows).map((r) => r.id)).toEqual([1, 3]);
});

test('disabled rows keep their slot when visible widgets reorder (desktop)', () => {
  // id 2 is disabled and sits between 1 and 3 on the desktop.
  const rows = [row(1, 0), row(2, 1, null, false), row(3, 2), row(4, 3)];
  expect(fullOrderForScope(rows, false, [4, 3, 1])).toEqual([4, 2, 3, 1]);
});

test('disabled rows keep their slot when visible widgets reorder (mobile)', () => {
  const rows = [row(1, 0, 2), row(2, 1, 0, false), row(3, 2, 1), row(4, 3, 3)];
  // Mobile scope order is [2(disabled), 3, 1, 4]; swapping visible 1/3 keeps 2 first.
  expect(fullOrderForScope(rows, true, [1, 3, 4])).toEqual([2, 1, 3, 4]);
});

test('moveIdTo / moveIdBy clamp and ignore unknown ids', () => {
  expect(moveIdTo([1, 2, 3], 1, 99)).toEqual([2, 3, 1]);
  expect(moveIdTo([1, 2, 3], 3, -5)).toEqual([3, 1, 2]);
  expect(moveIdBy([1, 2, 3], 2, 1)).toEqual([1, 3, 2]);
  expect(moveIdBy([1, 2, 3], 1, -1)).toEqual([1, 2, 3]);
  expect(moveIdTo([1, 2, 3], 42, 0)).toEqual([1, 2, 3]);
});

test('insertion index splits the target card at its midpoint', () => {
  const ids = [2, 3]; // dragged id 1 already removed
  const target = { top: 100, height: 80 };
  expect(insertionIndexWithout(ids, 2, 110, target)).toBe(0);
  expect(insertionIndexWithout(ids, 2, 170, target)).toBe(1);
  expect(insertionIndexWithout(ids, 3, 500, target)).toBe(2);
  expect(insertionIndexWithout(ids, 99, 110, target)).toBe(-1);
});

test('withScopeOrder leaves rows missing from the order untouched', () => {
  const rows = [row(1, 5, 7), row(2, 6, null)];
  const out = withScopeOrder(rows, [2], false);
  expect(out[0]).toEqual(row(1, 5, 7));
  expect(out[1].position).toBe(0);
  expect(out[1].mobilePosition).toBeNull();
});

test('slotAt resolves gutters and the space under a short column to the nearest card', () => {
  const box = (id: number, left: number, top: number, height: number) => ({
    id,
    left,
    top,
    width: 100,
    height,
  });
  const boxes = [box(1, 0, 0, 100), box(2, 0, 120, 300), box(3, 120, 0, 80)];
  expect(slotAt(boxes, 50, 50)?.id).toBe(1);
  expect(slotAt(boxes, 50, 117)?.id).toBe(2);
  expect(slotAt(boxes, 150, 400)?.id).toBe(3); // below the short column, not the tall neighbour
  expect(slotAt(boxes, 900, 10)?.id).toBe(3);
  expect(slotAt([], 0, 0)).toBeNull();
});

test('edge autoscroll is still in the middle and ramps up towards the edges', () => {
  expect(edgeScrollSpeed(400, 800)).toBe(0);
  expect(edgeScrollSpeed(48, 800)).toBe(-9);
  expect(edgeScrollSpeed(-50, 800)).toBe(-18);
  expect(edgeScrollSpeed(752, 800)).toBe(9);
  expect(edgeScrollSpeed(900, 800)).toBe(18);
});
