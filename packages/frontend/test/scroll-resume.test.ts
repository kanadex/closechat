import assert from 'node:assert/strict';
import { test } from 'node:test';
import { anchoredScrollTop, anchorHeadroom, captureScroll, type ScrollSnapshot } from '../src/scroll-resume.ts';

test('an anchor keeps the same row under the container edge instead of the same pixels', () => {
  // Row sits 120 px below the container top when saved; after reload it sits at 300, so the
  // container has to scroll 180 px further to put the row back at 120.
  assert.equal(anchoredScrollTop(0, 300, 0, 120, 40), 180);
  assert.equal(anchoredScrollTop(50, 300, 10, 120, 40), 220);
});

test('a missing row or offset falls back to the recorded scroll offset and never goes negative', () => {
  assert.equal(anchoredScrollTop(0, undefined, 0, 120, 400), 400);
  assert.equal(anchoredScrollTop(0, 300, 0, undefined, 400), 400);
  assert.equal(anchoredScrollTop(0, 10, 100, 120, 5), 0);
});

test('capture keeps the first row that is still readable below the sticky headroom', () => {
  const rows = [
    { key: 'a', top: -100, bottom: -40 },
    { key: 'b', top: 10, bottom: 70 },
    { key: 'c', top: 200, bottom: 260 },
  ];
  const root = {
    scrollTop: 500,
    getBoundingClientRect: () => ({ top: 0, bottom: 600 }),
    querySelectorAll: () => rows.map(row => ({
      getBoundingClientRect: () => ({ top: row.top, bottom: row.bottom }),
      getAttribute: (name: string) => name === 'data-row' ? row.key : null,
    })),
  } as unknown as HTMLElement;
  const snapshot = captureScroll(root, '[data-row]', 'data-row');
  assert.deepEqual(snapshot, { top: 500, anchor: { key: 'b', offset: 10 } });
  assert.ok(anchorHeadroom === 42);
});

test('capture without scroll does not invent an anchor', () => {
  const root = { scrollTop: 0, getBoundingClientRect: () => ({ top: 0 }), querySelectorAll: () => [] } as unknown as HTMLElement;
  const snapshot: ScrollSnapshot = captureScroll(root, '[data-row]', 'data-row');
  assert.deepEqual(snapshot, { top: 0 });
});
