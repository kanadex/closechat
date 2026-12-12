import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openMarker, closeMarker, syncManagedComments } from '../../packages/api-server/src/env-comments.ts';

const entry = { key: 'CLOSECHAT_PUBLIC_ORIGINS', value: 'self', comments: ['# 新说明', '# 例：https://a.example'] };

test('a managed block is updated in place', () => {
  const before = [openMarker(entry.key), '# 旧说明', closeMarker, entry.key + '=self', ''].join('\n');
  const after = syncManagedComments(before, [entry]);
  assert.equal(after.content, [openMarker(entry.key), ...entry.comments, closeMarker, entry.key + '=self', ''].join('\n'));
  assert.equal(after.changed, true);
});

test('comments outside the sentinels and the value line are never touched', () => {
  const before = ['# 我自己的备注', openMarker(entry.key), '# 旧说明', closeMarker, entry.key + '=https://mine.example', '# 尾部备注', ''].join('\n');
  const after = syncManagedComments(before, [entry]);
  assert.ok(after.content.startsWith('# 我自己的备注\n'));
  assert.ok(after.content.includes(entry.key + '=https://mine.example'));
  assert.ok(after.content.endsWith('# 尾部备注\n'));
});

test('a legacy file without sentinels wraps only the lines the schema declares', () => {
  const before = ['# 运维写的备注', '# 新说明', entry.key + '=self', ''].join('\n');
  const after = syncManagedComments(before, [entry]);
  const lines = after.content.split('\n');
  assert.equal(lines[0], '# 运维写的备注', 'foreign comments stay above the block');
  assert.equal(lines[1], openMarker(entry.key));
  assert.ok(lines.includes(closeMarker));
  assert.ok(lines.includes(entry.key + '=self'));
});

test('the second pass is a no-op', () => {
  const once = syncManagedComments([entry.key + '=self', ''].join('\n'), [entry]);
  const twice = syncManagedComments(once.content, [entry]);
  assert.equal(twice.changed, false);
  assert.equal(twice.content, once.content);
});

test('a commented-out key is not treated as configurable', () => {
  const before = ['# ' + entry.key + '=self', ''].join('\n');
  const after = syncManagedComments(before, [entry]);
  assert.equal(after.changed, false);
  assert.equal(after.content, before);
});
