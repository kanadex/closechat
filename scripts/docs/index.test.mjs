import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { catalog, json, markdown, render, roadmap } from './catalog.mjs';
import { buildIndex, updateIndex } from './index.mjs';
import { checkLinks } from './links.mjs';

const topic = 'docs/architecture/PROTOCOL.md';
const old = 'docs/archive/guide.md';
const page = (title, status = 'active', extra = '') => {
  const state = { active: '现行', planned: '计划', superseded: '已取代', archived: '已归档' }[status];
  const target = extra.includes('targetStage: S1') ? '，目标 S1' : '';
  return '<!--\nstatus: ' + status + '\nversion: 0.1.0\nstage: S0\nsummary: "范围 | 验收"\n' +
    extra + '-->\n\n# ' + title + '\n\n> **' + state + '**（版本 `0.1.0`，阶段 S0' + target + '）\n>\n> 已有实现及适用范围。\n';
};
const replacement = path => page('旧版', 'superseded', 'supersededBy: "' + path + '"\n');
const fixture = () => ({
  version: '0.1.0',
  files: [],
  pages: new Map([
    ['docs/README.md', page('文档')], [roadmap, page('路线图')], [topic, page('接口')],
    ['docs/plans/future.md', page('计划', 'planned', 'targetStage: S1\n')],
    [old, replacement('../architecture/PROTOCOL.md')],
  ]),
});

function sandbox(t) {
  const root = mkdtempSync(join(tmpdir(), 'clct-docs-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('two outputs stay byte-identical across traversal order, CRLF and repeated builds', () => {
  const input = fixture();
  input.pages.set('plugins/builtin/example/docs/README.md', 'independent');
  input.pages.set('plugins/sdk/README.md', 'independent');
  const first = buildIndex(input);
  const reversed = new Map([...input.pages].reverse().map(([k, v]) => [k, v.replaceAll('\n', '\r\n')]));
  assert.deepEqual(first.outputs, buildIndex({ ...input, pages: reversed }).outputs);
  assert.ok(first.outputs.get(markdown).includes('范围 \\| 验收'));
  const index = JSON.parse(first.outputs.get(json));
  assert.equal(index.stage, 'S0');
  assert.equal(index.documents.length, 5);
  assert.equal(index.documents.find(doc => doc.status === 'planned').targetStage, 'S1');
  assert.equal(index.documents.at(-1).supersededBy, topic);
  const pages = new Map([...input.pages, ...first.outputs]);
  assert.deepEqual(buildIndex({ ...input, pages }).outdated, []);
  pages.set(markdown, 'manual');
  assert.deepEqual(buildIndex({ ...input, pages }).outdated, [markdown]);
});

test('a new release retains the last reviewed version and stage of each topic', () => {
  const input = fixture();
  input.version = '0.1.1';
  input.pages.set(roadmap, page('路线图').replaceAll('S0', 'S1'));
  input.pages.set(topic, page('接口').replaceAll('0.1.0', input.version).replaceAll('S0', 'S1'));
  const { outputs } = buildIndex(input);
  const index = JSON.parse(outputs.get(json));
  assert.deepEqual([index.version, index.stage], ['0.1.1', 'S1']);
  const baselines = new Map(index.documents.map(doc => [doc.path, [doc.version, doc.stage]]));
  assert.deepEqual(baselines.get('docs/README.md'), ['0.1.0', 'S0']);
  assert.deepEqual(baselines.get(roadmap), ['0.1.0', 'S1']);
  assert.deepEqual(baselines.get(topic), ['0.1.1', 'S1']);
  const contents = outputs.get(markdown);
  assert.ok(contents.includes('[文档](README.md)（0.1.0，S0）'));
  assert.ok(contents.includes('[路线图](architecture/04-ROADMAP-AND-STAGE-GATES.md)（0.1.0，S1）'));
  assert.ok(contents.includes('[接口](architecture/PROTOCOL.md)　'));
});

test('both plugin guides and nested loader plans belong to the repository catalog', () => {
  const input = fixture();
  const paths = ['docs/plugin-development/README.md', 'docs/plugin-loader/README.md', 'docs/plugin-loader/plan/01-STATUS.md'];
  for (const file of paths) {
    input.pages.set(file, '# Missing metadata');
    assert.throws(() => buildIndex(input), /文首/);
    input.pages.set(file, page(file));
  }
  const { outputs } = buildIndex(input);
  const contents = outputs.get(markdown);
  assert.doesNotMatch(contents, /·/);
  assert.match(contents, /^## 插件开发$/m);
  assert.match(contents, /^## 插件装载器$/m);
  for (const file of paths) {
    assert.ok(contents.includes('](' + file.slice(5) + ')'));
    assert.ok(JSON.parse(outputs.get(json)).documents.some(doc => doc.path === file));
  }
  input.pages.set(paths[2], page('计划') + '[断链](missing.md)');
  assert.throws(() => buildIndex(input), /missing.md/);
});

test('reader labels match the metadata and the list keeps exceptions to the common baseline', () => {
  const input = fixture();
  const valid = input.pages.get(topic);
  for (const mismatch of [
    valid.replace('**现行**', '**计划**'), valid.replace('`0.1.0`', '`0.0.9`'),
    valid.replace('阶段 S0', '阶段 S1'), valid.replace('> 已有实现及适用范围。', ''), valid.replace('范围', '-->'), valid.replace('范围', '--!>'),
    valid.replace('-->\n\n#', '-->\n#'), valid.replace('接口\n\n>', '接口\n插入说明\n>'),
  ]) {
    input.pages.set(topic, mismatch);
    assert.throws(() => buildIndex(input), /PROTOCOL.md/);
  }
  input.pages.set(topic, valid.replaceAll('0.1.0', '0.0.9'));
  const output = buildIndex(input).outputs.get(markdown);
  assert.doesNotMatch(output, /^\|/m);
  assert.match(output, /^- .*PROTOCOL\.md.*0\.0\.9.*S0/m);
  assert.match(output, /^- .*future\.md.*目标 S1/m);
  assert.match(output, /^- .*guide\.md.*后续文档.*PROTOCOL\.md/m);
  input.pages.set(old, page('旧版', 'archived'));
  assert.match(buildIndex(input).outputs.get(markdown), /guide\.md.*已归档/);
  const plan = 'docs/plans/future.md';
  input.pages.set(plan, input.pages.get(plan).replace('，目标 S1', ''));
  assert.throws(() => buildIndex(input), /future.md/);
});

test('unknown fields, false baselines and invalid lifecycle transitions fail', () => {
  const input = fixture();
  const valid = input.pages.get(topic);
  for (const value of [
    '# 无文首', valid.replace('status: active', 'status: draft'),
    valid.replaceAll('S0', 'S1'), valid.replaceAll('0.1.0', '0.2.0'),
    valid.replace('version: 0.1.0\n', ''), valid.replace('summary:', 'note:'),
    valid.replace('summary:', 'summary: first\nsummary:'), page('归档', 'archived'),
    page('现行', 'active', 'targetStage: S1\n'),
  ]) {
    input.pages.set(topic, value);
    assert.throws(() => buildIndex(input), /PROTOCOL.md/);
  }
});

test('successor paths must terminate at an active document without cycles', () => {
  const { pages, version } = fixture();
  pages.set(old, page('旧版', 'superseded'));
  assert.throws(() => catalog(pages, version), /supersededBy/);
  pages.set(old, replacement('gone.md'));
  assert.throws(() => catalog(pages, version), /找不到替代页/);
  pages.set(old, replacement('../plans/future.md'));
  assert.throws(() => catalog(pages, version), /现行文档/);
  pages.set(old, replacement('second.md'));
  pages.set('docs/archive/second.md', replacement('guide.md'));
  assert.throws(() => catalog(pages, version), /成环/);
});

test('release notes and legal texts retain their own version and date semantics', () => {
  const { pages, version } = fixture();
  const release = 'docs/changelogs/v0.1.0.md';
  pages.set(release, '# CloseChat v0.1.0 (Soule)\n\n## 安装');
  pages.set('docs/PRIVACY.md', '# 隐私政策\n\n更新于 2026 年 12 月 26 日');
  const index = JSON.parse(render(catalog(pages, version)).get(json));
  assert.equal(index.documents.find(doc => doc.path === release).version, version);
  assert.equal(index.documents.find(doc => doc.path === 'docs/PRIVACY.md').stage, undefined);
  pages.set(release, '# CloseChat v0.1.1 (Soule)');
  assert.throws(() => catalog(pages, version), /版本不匹配/);
});

test('relative links use exact path case and headings, ignoring fenced and inline examples', () => {
  const pages = new Map([[topic, '# 协议\n\n## 接口\n\n## 接口\n'], [roadmap,
    '[第二处](PROTOCOL.md#接口-1)\n`[示例](missing.md)`\n~~~md\n[示例](missing.md)\n~~~']]);
  assert.equal(checkLinks(pages, []), 1);
  pages.set(roadmap, '[错误](protocol.md)');
  assert.throws(() => checkLinks(pages, []), /大小写/);
  pages.set(roadmap, '[错误](PROTOCOL.md#缺失)');
  assert.throws(() => checkLinks(pages, []), /找不到标题/);
});

test('staged generation uses only the candidate snapshot and selects only derived files', t => {
  const root = sandbox(t);
  const input = fixture();
  mkdirSync(join(root, 'docs/architecture'), { recursive: true });
  writeFileSync(join(root, topic), page('尚未暂存'));
  const selected = [];
  const stage = files => selected.push(...files);
  const result = updateIndex(root, input, { stage });
  assert.equal(result.updated, 2);
  assert.deepEqual(selected, [markdown, json]);
  assert.doesNotMatch(readFileSync(join(root, markdown), 'utf8'), /尚未暂存/);
  assert.equal(readFileSync(join(root, topic), 'utf8'), page('尚未暂存'));
  for (const file of selected) input.pages.set(file, readFileSync(join(root, file), 'utf8'));
  assert.equal(updateIndex(root, input, { stage }).updated, 0);
  input.pages.set(topic, page('更新接口'));
  writeFileSync(join(root, json), 'manual');
  assert.throws(() => updateIndex(root, input, { stage }), /未暂存/);
  assert.equal(readFileSync(join(root, markdown), 'utf8'), input.pages.get(markdown));
  assert.equal(readFileSync(join(root, json), 'utf8'), 'manual');
  assert.equal(selected.length, 2);
});

test('read-only checks report a missing or edited output without repairing it', t => {
  const root = sandbox(t);
  const input = fixture();
  assert.throws(() => updateIndex(root, input, { check: true }), /不一致/);
  input.pages.set(json, 'changed');
  assert.throws(() => updateIndex(root, input, { check: true }), /doc-index.json/);
  assert.throws(() => readFileSync(join(root, json)), { code: 'ENOENT' });
});
