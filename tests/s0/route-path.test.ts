import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createVisits, resumePath, pluginSettingsTarget, tabResume, profileHref, profileUsername, settingsDocument, settingsSection } from '../../packages/frontend/src/route-path.ts';
import { activityPath, activityRange, activityRoute } from '../../packages/frontend/src/activity-route.ts';

test('a profile URL describes just the requested date interval', () => {
  const today = '2026-12-28';
  const original = '/profiles/settings?other=1&year=2026&from=2026-12-24&to=2026-12-24&more=4';
  const month = activityRange({month:'2026-09'},today);
  const path = activityPath(original,month);
  assert.equal(path,'/profiles/settings?other=1&from=2026-09-01&to=2026-09-30');
  assert.equal(profileUsername(path),'settings');
  assert.deepEqual(activityRoute(path),month);
  assert.equal(activityPath(path),'/profiles/settings?other=1');
  assert.equal(activityRange({month:'2024-02'},today).to,'2024-02-29');
  assert.equal(activityRange({month:'2026-12'},today).to,today);
  const future = activityRange({month:'2028-02'},'2028-01-01');
  assert.deepEqual(future,{from:'2028-02-01',to:'2028-02-29'});
  assert.deepEqual(activityRoute(activityPath('/peer',future)),future);
  const range = {from:'2023-12-31',to:'2025-12-31'};
  assert.deepEqual(activityRoute(activityPath('/peer',range)),range);
  for (const invalid of ['from=2025-02-29&to=2025-03-01','from=2024-01-01','to=2024-05-01',
    'from=2024-01-01&to=2023-12-31','from=2020-01-01&from=2020-01-04&to=2020-01-05']) {
    assert.equal(activityRoute('/peer?'+invalid),undefined);
  }
});

test('the same URL retains a reading position only for a return or tab switch', () => {
  const visits = createVisits('/messages');
  const root = visits.get();
  const chat = visits.move('/messages/one', 'open');
  const child = visits.move('/messages/one/plugins/sample.reader', 'open');
  visits.move('/settings', 'tab');
  assert.equal(visits.move(child.path, 'tab').id, child.id);
  assert.equal(visits.move(chat.path, 'back').id, chat.id);
  assert.equal(visits.move(root.path, 'back').id, root.id);
  const again = visits.move(chat.path, 'open');
  assert.notEqual(again.id, chat.id);
  assert.equal(visits.move(chat.path, 'open', chat.id).id, chat.id);
  assert.equal(visits.move(chat.path, 'open', again.id).id, again.id);
  visits.reset();
  assert.notEqual(visits.move(chat.path, 'open', chat.id).id, chat.id);
});

test('breadcrumb returns follow the current branch, including a friend opening chat', () => {
  const visits = createVisits('/settings');
  const root = visits.get();
  const first = visits.move('/settings/profile', 'open');
  visits.move('/settings/profile/edit', 'open');
  assert.equal(visits.move('/settings', 'back').id, root.id);
  const second = visits.move('/settings/profile', 'open');
  assert.notEqual(second.id, first.id);
  visits.move('/settings/profile/devices', 'open');
  assert.equal(visits.move('/settings/profile', 'back').id, second.id);
  const friends = visits.move('/friends', 'tab');
  visits.move('/messages/abc?from=friends', 'open');
  assert.equal(visits.move('/friends', 'back').id, friends.id);
});

test('plugin subpages resume without carrying arbitrary queries or replaying message jumps', () => {
  const base = '/settings/plugins/example.test/preferences';
  const id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const path = base + '?page=rules&conversation=' + id;
  const global='/messages/'+id+'/plugins/example.test?page=rules&global=1';
  assert.equal(resumePath(global+'&ticket=secret'),global);
  assert.equal(resumePath(base+'?global=1'),base);
  assert.equal(resumePath(path + '&other=private'), path);
  assert.equal(resumePath('/messages/abc?seq=12&media=one'), '/messages/abc');
  assert.equal(resumePath(base + '?page=../../other&conversation=bad'), base);
  const item={preinstalled:true,bundle:{id:'example.test',client:{surfaces:[{slot:'settings.page',id:'preferences',legacySettings:'old'}]}}};
  const canonical='plugins/example.test/preferences';
  for(const p of ['/settings/old','/settings/plugins/example.test',base+'?page=keys'])assert.equal(settingsDocument(p,[item]),canonical);
  assert.equal(settingsDocument('/settings/old',[{...item,preinstalled:false}]),'root');
  assert.equal(settingsDocument('/settings/old',[item,item]),'root');
  assert.equal(settingsDocument('/settings/privacy',[item]),'privacy');
  assert.equal(resumePath('/plugins/example.test?page=keys'), '/plugins/example.test');
  const visits = createVisits(base);
  const original = visits.get();
  const scoped = visits.move(path, 'open');
  visits.move('/messages', 'tab');
  assert.equal(visits.move(path, 'tab').id, scoped.id);
  assert.equal(visits.move(base, 'back').id, original.id);
});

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
  tabResume.visit('a', '/plugins/example.tools');
  const standalone = '/plugins/example.tools/view/tasks';
  tabResume.visit('a', standalone + '?page=reports');
  assert.equal(tabResume.destination(standalone), standalone + '?page=reports');
  assert.equal(tabResume.destination('/plugins'), '/plugins/example.tools');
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
  assert.equal(settingsSection('/settings/data/history?from=settings'), 'data/history');
  assert.equal(settingsSection('/settings/about/'), 'about');
  for (const page of ['messages/stickers','messages/stickers/archived','messages/stickers/popular']) {
    assert.equal(settingsDocument('/settings/'+page+'/?from=chat',[]),page);
  }
  assert.equal(settingsSection('/settings/unknown'), 'root');
  for (const path of ['/settings/profile', '/settings/profile/edit', '/settings/profile/devices', '/settings/security/fingerprint', '/settings/data/cache-content', '/settings/data/history']) {
    assert.equal(profileUsername(path), null, path + ' must stay inside settings, not become a profile');
  }
});
