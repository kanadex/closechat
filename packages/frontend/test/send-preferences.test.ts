import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createInputTabPreferences, inputTabKey, createSendPreferences, enterSends, projectSendMode, sendStorageKey } from '../src/ui-preferences/send.ts';

function fixture(initial: string | null = null) {
  let data = initial;
  let writes = 0;
  const storage = () => ({ getItem: () => data, setItem(key: string, value: string) {
    assert.equal(key, sendStorageKey);
    data = value;
    writes++;
  } });
  return { storage, data: () => data, writes: () => writes };
}

test('send preference defaults to Enter and persists Ctrl+Enter across reloads', () => {
  const fake = fixture();
  const store = createSendPreferences(fake.storage);
  assert.equal(store.get(), 'enter');
  assert.equal(fake.writes(), 0);
  store.set('ctrl-enter');
  assert.equal(createSendPreferences(fake.storage).get(), 'ctrl-enter');
  assert.deepEqual(JSON.parse(fake.data()!), { sendMode: 'ctrl-enter' });
  store.set('enter');
  assert.equal(createSendPreferences(fake.storage).get(), 'enter');
});

test('send preference rejects unknown storage values and blocked storage keeps live updates', () => {
  assert.equal(projectSendMode({ sendMode: 'shift' }), 'enter');
  assert.equal(projectSendMode(null), 'enter');
  assert.equal(createSendPreferences(fixture('{').storage).get(), 'enter');
  const store = createSendPreferences(() => { throw new Error('disabled'); });
  let updates = 0;
  const stop = store.subscribe(() => updates++);
  store.set('ctrl-enter');
  store.set('ctrl-enter');
  assert.equal(store.get(), 'ctrl-enter');
  assert.equal(updates, 1);
  Reflect.apply(store.set, undefined, ['other']);
  assert.equal(store.get(), 'ctrl-enter');
  stop();
  store.set('enter');
  assert.equal(updates, 1);
});

test('the input panel only persists its local tab and refreshes other windows on the next open', () => {
  const data = new Map([[sendStorageKey, '{"sendMode":"ctrl-enter"}']]);
  const storage = () => ({ getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); } });
  const panel = createInputTabPreferences(storage);
  assert.equal(panel.get(), 'symbols');
  assert.equal(data.size, 1);
  let calls = 0;
  const stop = panel.subscribe(() => { calls++; });
  panel.set('gif');
  panel.set('gif');
  assert.equal(data.get(inputTabKey), 'gif');
  assert.equal(createInputTabPreferences(storage).get(), 'gif');
  assert.equal(createSendPreferences(storage).get(), 'ctrl-enter');
  Reflect.apply(panel.set, undefined, ['{"gif":true}']);
  assert.equal(data.get(inputTabKey), 'gif');
  data.set(inputTabKey, 'unknown');
  assert.equal(panel.get(), 'gif');
  panel.refresh();
  assert.equal(panel.get(), 'symbols');
  assert.equal(calls, 2);
  stop();
  panel.set('gif');
  assert.equal(calls, 2);
  assert.equal(data.size, 2);
});

test('denied or full local storage still allows switching the panel in memory', () => {
  for (const storage of [() => undefined, () => { throw new Error('disabled'); },
    () => ({ getItem: () => 'symbols', setItem: () => { throw new Error('full'); } })]) {
    const panel = createInputTabPreferences(storage);
    panel.set('gif');
    panel.refresh();
    assert.equal(panel.get(), 'gif');
    panel.set('symbols');
    assert.equal(panel.get(), 'symbols');
  }
});

test('enterSends keeps Enter sending in default mode and requires Ctrl/Meta in ctrl-enter mode', () => {
  const press = (overrides: Partial<{ key: string; shiftKey: boolean; ctrlKey: boolean; metaKey: boolean }> = {}) => ({
    key: 'Enter', shiftKey: false, ctrlKey: false, metaKey: false, ...overrides,
  });
  assert.equal(enterSends('enter', press()), true);
  assert.equal(enterSends('enter', press({ shiftKey: true })), false);
  assert.equal(enterSends('enter', press({ ctrlKey: true })), true);
  assert.equal(enterSends('ctrl-enter', press()), false);
  assert.equal(enterSends('ctrl-enter', press({ shiftKey: true })), false);
  assert.equal(enterSends('ctrl-enter', press({ ctrlKey: true })), true);
  assert.equal(enterSends('ctrl-enter', press({ metaKey: true })), true);
  assert.equal(enterSends('ctrl-enter', press({ ctrlKey: true, shiftKey: true })), false);
  assert.equal(enterSends('ctrl-enter', press({ key: 'a', ctrlKey: true })), false);
});
