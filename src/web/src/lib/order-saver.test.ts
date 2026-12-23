import { expect, test } from 'bun:test';
import { createOrderSaver } from './order-saver';

function harness() {
  const calls: Array<{ value: string; finish: (ok: boolean) => void }> = [];
  const reverts: string[] = [];
  const saver = createOrderSaver<string>({
    save: (value) => new Promise((finish) => calls.push({ value, finish })),
    revert: (value) => reverts.push(value),
  });
  const finish = async (index: number, ok: boolean) => {
    calls[index].finish(ok);
    await Bun.sleep(0);
  };
  return { saver, calls, reverts, finish };
}

test('saves run one at a time and pending orders collapse into the newest', async () => {
  const { saver, calls, reverts, finish } = harness();
  saver.push('b', 'a');
  saver.push('c', 'b');
  saver.push('d', 'c');
  expect(calls.map((c) => c.value)).toEqual(['b']);
  await finish(0, true);
  expect(calls.map((c) => c.value)).toEqual(['b', 'd']);
  await finish(1, true);
  expect(reverts).toEqual([]);
});

test('a failed save reverts to the last order the server accepted', async () => {
  const { saver, reverts, finish } = harness();
  saver.push('b', 'a');
  saver.push('c', 'b');
  await finish(0, true);
  await finish(1, false);
  expect(reverts).toEqual(['b']);
});

test('a failure superseded by a newer order stays quiet, and both failing goes back to the start', async () => {
  const { saver, reverts, finish } = harness();
  saver.push('b', 'a');
  saver.push('c', 'b');
  await finish(0, false);
  expect(reverts).toEqual([]);
  await finish(1, false);
  expect(reverts).toEqual(['a']);
});

test('the saver keeps working after a failure', async () => {
  const { saver, calls, reverts, finish } = harness();
  saver.push('b', 'a');
  await finish(0, false);
  saver.push('c', 'a');
  await finish(1, true);
  expect(calls.map((c) => c.value)).toEqual(['b', 'c']);
  expect(reverts).toEqual(['a']);
});
