import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLayoutPreferences, layoutStorageKey } from '../src/ui-preferences/layout.ts';

function fixture(initial: string | null = null) {
  let data = initial;
  let writes = 0;
  const storage = () => ({ getItem: () => data, setItem(key: string, value: string) {
    assert.equal(key, layoutStorageKey);
    data = value;
    writes++;
  } });
  return { storage, data: () => data, writes: () => writes };
}

test('layout preferences persist three independent values across reloads', () => {
  const fake = fixture();
  const store = createLayoutPreferences(fake.storage);
  assert.equal(store.get('sidebarCollapsed'), true);
  assert.equal(store.get('listWidth'), 94);
  assert.equal(store.get('composerHeight'), 132);
  assert.equal(fake.writes(), 0);
  store.set('sidebarCollapsed', false);
  store.set('listWidth', 208);
  store.set('composerHeight', 186);
  store.set('settingsPaneWidth', 312);
  const restored = createLayoutPreferences(fake.storage);
  assert.equal(restored.get('sidebarCollapsed'), false);
  assert.equal(restored.get('listWidth'), 208);
  assert.equal(restored.get('composerHeight'), 186);
  assert.equal(restored.get('settingsPaneWidth'), 312);
});

test('layout preference storage projects only the allowed fields and bounds dimensions', () => {
  const fake = fixture(JSON.stringify({ sidebarCollapsed: 'false', listWidth: -5, composerHeight: '500', extra: 'ignored' }));
  const store = createLayoutPreferences(fake.storage);
  assert.equal(store.get('sidebarCollapsed'), true);
  assert.equal(store.get('listWidth'), 60);
  assert.equal(store.get('composerHeight'), 132);
  store.set('composerHeight', 99999);
  assert.deepEqual(JSON.parse(fake.data()!), { sidebarCollapsed: true, listWidth: 60, composerHeight: 1200, settingsPaneWidth: 252 });
  Reflect.apply(store.set, undefined, ['extra', 'ignored']);
  assert.equal(fake.writes(), 1);
});

test('malformed or blocked storage does not prevent live updates', () => {
  assert.equal(createLayoutPreferences(fixture('{').storage).get('listWidth'), 94);
  const store = createLayoutPreferences(() => { throw new Error('disabled'); });
  let updates = 0;
  const stop = store.subscribe(() => updates++);
  store.set('composerHeight', 200);
  store.set('composerHeight', 200);
  assert.equal(store.get('composerHeight'), 200);
  assert.equal(updates, 1);
  stop();
  store.set('sidebarCollapsed', false);
  assert.equal(updates, 1);
});