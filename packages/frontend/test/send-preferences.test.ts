import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSendPreferences, enterSends, projectSendMode, sendStorageKey } from '../src/ui-preferences/send.ts';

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
