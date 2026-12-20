import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pluginSettingsTarget, tabResume, profileHref, profileUsername, settingsSection } from '../../packages/frontend/src/route-path.ts';

test('sign-in resumes only a canonical unscoped plugin page', () => {
  const root = '/settings/plugins/example.tools';
  for (const path of [root, root + '?page=register', root + '/general?page=keys']) {
    assert.equal(pluginSettingsTarget(path), path);
  }
  for (const path of ['/login', '//example.net', 'https://localhost' + root, '/settings/veil', root + '/../keys',
    root + '?page=keys&conversation=private', root + '?page=x%2Fy', root + '?page=x#y', root + '?next=/login']) {
    assert.equal(pluginSettingsTarget(path), null);
  }
});

test('tab resume keeps only destinations and bounded snapshots of the active session', () => {
  tabResume.visit('a', '/messages/one?from=files&seq=42');
  tabResume.visit('a', '/files/related/picture');
  tabResume.visit('a', '/settings');
  assert.equal(tabResume.destination('/messages'), '/messages/one');
  assert.equal(tabResume.destination('/files'), '/files/related/picture');
  for (let i = 0; i < 13; i++) tabResume.save(String(i), i);
  assert.equal(tabResume.read('0'), undefined);
  assert.equal(tabResume.read('12'), 12);
  tabResume.visit('b', '/messages');
  assert.equal(tabResume.destination('/files'), '/files');
  assert.equal(tabResume.read('12'), undefined);
  tabResume.visit(undefined, '/login');
  tabResume.save('stale', 1);
  assert.equal(tabResume.read('stale'), undefined);
});

test('top-level pages are never read as usernames', () => {
  for (const path of ['/messages', '/friends', '/settings', '/queue', '/login', '/welcome']) {
    assert.equal(profileUsername(path), null, path + ' must not open a profile');
  }
});

test('a plain segment and the /profiles alias still resolve to a username', () => {
  assert.equal(profileUsername('/kanadex'), 'kanadex');
  assert.equal(profileUsername('/profiles/kanadex'), 'kanadex');
});

test('reserved names get the alias route when rendered as a link', () => {
  assert.equal(profileHref('queue'), '/profiles/queue');
  assert.equal(profileHref('kanadex'), '/kanadex');
});
test('settings subpages keep one route tree across desktop and mobile', () => {
  assert.equal(settingsSection('/settings'), 'root');
  assert.equal(settingsSection('/settings/profile'), 'profile');
  assert.equal(settingsSection('/settings/profile/devices'), 'profile/devices');
  assert.equal(settingsSection('/settings/profile/edit'), 'profile/edit');
  assert.equal(settingsSection('/settings/security/fingerprint'), 'security/fingerprint');
  assert.equal(settingsSection('/settings/data/cache-content?from=chat'), 'data/cache-content');
  assert.equal(settingsSection('/settings/about/'), 'about');
  assert.equal(settingsSection('/settings/unknown'), 'root');
  for (const path of ['/settings/profile', '/settings/profile/edit', '/settings/profile/devices', '/settings/security/fingerprint', '/settings/data/cache-content']) {
    assert.equal(profileUsername(path), null, path + ' must stay inside settings, not become a profile');
  }
});
