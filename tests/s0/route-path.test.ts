import assert from 'node:assert/strict';
import { test } from 'node:test';
import { profileHref, profileUsername } from '../../packages/frontend/src/route-path.ts';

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
