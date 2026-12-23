/**
 * Serialises optimistic order saves.
 *
 * The caller shows a new order immediately and pushes it here. One request is
 * in flight at a time, so a slow early save can never land after a later one;
 * orders pushed meanwhile collapse into the newest, since each is a full list.
 * When the newest save fails, `revert` receives the last order the server
 * accepted. A failure that a newer order already supersedes is not reported.
 */
export function createOrderSaver<T>({
  save,
  revert,
}: {
  save: (value: T) => Promise<boolean>;
  revert: (confirmed: T) => void;
}) {
  const queue: T[] = [];
  let confirmed: T;
  let busy = false;

  async function drain() {
    busy = true;
    while (queue.length > 0) {
      const value = queue.splice(0).at(-1) as T;
      const ok = await save(value).catch(() => false);
      if (ok) confirmed = value;
      else if (queue.length === 0) revert(confirmed);
    }
    busy = false;
  }

  return {
    /** `previous` is what was on screen before `value`; it is the revert target when idle. */
    push(value: T, previous: T) {
      queue.push(value);
      if (busy) return;
      confirmed = previous;
      void drain();
    },
  };
}

/** Post a widget order. `null` clears the phone order so phones follow the desktop. */
export async function postOrder(ids: readonly number[] | null, mobile: boolean): Promise<boolean> {
  const path = ids === null ? 'mobile-reset' : mobile ? 'mobile-reorder' : 'reorder';
  try {
    const res = await fetch(`/api/integrations/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: ids ?? [] }),
      // A hung request would otherwise hold back every later save.
      signal: AbortSignal.timeout(10_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}
