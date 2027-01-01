import { posix as path } from 'node:path';
import { isReleaseVersion } from '../build/revision.ts';

export const markdown = 'docs/index.md';
export const json = 'docs/_meta/doc-index.json';
export const roadmap = 'docs/architecture/04-ROADMAP-AND-STAGE-GATES.md';

const sections = new Map([
  ['项目', { '.': '阅读指南', architecture: '架构', reference: '参考' }],
  ['客户端', { chat: '聊天', settings: '设置', ui: '界面', media: '媒体' }],
  ['扩展', { stickers: '贴纸制作', 'plugin-development': '插件开发', 'plugin-loader': '插件装载器' }],
  ['部署', { operations: '运维', 'load-balancing': '负载均衡' }],
  ['项目演进', { plans: '计划', records: '记录', changelogs: '发行说明', archive: '历史归档' }],
]);
const topics = new Map([...sections.values()].flatMap(group => Object.entries(group)));
const states = new Map(Object.entries({
  active: '现行', planned: '计划', record: '记录', deprecated: '弃用中',
  superseded: '已取代', archived: '已归档',
}));
const fields = new Set(['status', 'version', 'stage', 'summary', 'targetStage', 'supersededBy']);

export function isSource(file) {
  return /^docs\/.+\.md$/u.test(file) && file !== markdown;
}

// Keep the flat YAML mapping out of GitHub's rendered page header.
function frontmatter(file, text) {
  const block = /^<!--\n([\s\S]+?)\n-->\n\n/.exec(text);
  if (!block || /--!?>/.test(block[1])) throw Error(file + ' 文首需要用 <!-- 和 --> 包围 YAML 元数据');
  const data = {};
  for (const line of block[1].split('\n')) {
    const pair = /^([a-zA-Z]+): (.+)$/.exec(line);
    if (!pair || !fields.has(pair[1]) || Object.hasOwn(data, pair[1])) {
      throw Error(file + ' 不支持或重复的字段 ' + line);
    }
    const [, key, raw] = pair;
    let value = raw;
    if (key === 'summary' || key === 'supersededBy' || !/^[a-zA-Z0-9.-]+$/.test(raw)) {
      try { value = JSON.parse(raw); }
      catch { throw Error(file + ' 的 ' + key + ' 需要用双引号包围字符串'); }
    }
    if (typeof value !== 'string' || !value.trim() || /[\u0000-\u001f]/.test(value)) {
      throw Error(file + ' 的 ' + key + ' 必须是非空单行文本');
    }
    data[key] = value;
  }
  for (const key of ['status', 'version', 'stage', 'summary']) {
    if (!Object.hasOwn(data, key)) throw Error(file + ' 缺少字段 ' + key);
  }
  const { status, version, stage, targetStage, supersededBy } = data;
  if (!states.has(status)) throw Error(file + ' 未知状态 ' + status);
  if (!isReleaseVersion(version)) throw Error(file + ' 版本格式错误 ' + version);
  if (!/^S(0|[1-9]\d*)$/.test(stage) ||
      (targetStage && (status !== 'planned' || !/^S(0|[1-9]\d*)$/.test(targetStage)))) {
    throw Error(file + ' 阶段或目标阶段无效');
  }
  if (file.startsWith('docs/archive/') !== ['superseded', 'archived'].includes(status)) {
    throw Error(file + ' 的状态与归档目录不符');
  }
  if (file.startsWith('docs/plans/') && status !== 'planned') throw Error(file + ' 计划须标为 planned');
  if (status === 'superseded' && !supersededBy) throw Error(file + ' 缺少 supersededBy');
  if (supersededBy && !['superseded', 'deprecated', 'archived'].includes(status)) {
    throw Error(file + ' 现行文档不能指定替代页');
  }
  const body = text.slice(block[0].length);
  const label = '> **' + states.get(status) + '**（版本 `' + version + '`，阶段 ' + stage +
    (targetStage ? '，目标 ' + targetStage : '') + '）';
  const [, separator, statusLine, ...notes] = body.split('\n');
  if (separator !== '' || statusLine !== label) throw Error(file + ' 一级标题下空一行，标明 ' + label);
  const first = notes.find(line => line !== '>');
  if (!/^> \S/u.test(first ?? '')) throw Error(file + ' 状态引文需说明适用范围与限制');
  return { data, body };
}

function readEntry(file, text) {
  let body = text;
  let data;
  let topic = file.slice(5).split('/')[0];
  // These files are also delivered verbatim to readers outside the source tree.
  if (file === 'docs/PRIVACY.md' || file === 'docs/TERMS.md') {
    topic = 'reference';
    const date = text.match(/^更新于 .+$/m)?.[0];
    if (!date) throw Error(file + ' 缺少更新日期');
    data = { status: 'active', summary: date };
  } else if (topic === 'changelogs') {
    const version = path.basename(file, '.md').slice(1);
    if (!isReleaseVersion(version) || !text.startsWith('# CloseChat v' + version + ' (') ||
        file !== 'docs/changelogs/v' + version + '.md') throw Error(file + ' 发行说明版本不匹配');
    data = { status: 'record', version, summary: '本版内容与升级说明' };
  } else {
    if (file === 'docs/README.md') topic = '.';
    ({ data, body } = frontmatter(file, text));
  }
  const title = /^# (.+)/.exec(body)?.[1]?.trim();
  if (!title) throw Error(file + ' 需要一级标题');
  if (!topics.has(topic)) throw Error(file + ' 未登记主题 ' + topic);
  const { status, version, stage, summary, targetStage, supersededBy } = data;
  const entry = { path: file, title, topic: topics.get(topic), status, version, stage, summary, targetStage };
  if (supersededBy) {
    if (path.isAbsolute(supersededBy) || supersededBy.includes('\\')) throw Error(file + ' 需要相对路径');
    entry.supersededBy = path.join(path.dirname(file), supersededBy);
  }
  return entry;
}

function newerThan(value, version) {
  const parts = input => {
    const [release, pre] = input.split('-');
    const [tag, n] = pre?.split('.') ?? ['stable', '0'];
    return [...release.split('.').map(Number), ['alpha', 'beta', 'rc', 'stable'].indexOf(tag), Number(n)];
  };
  const current = parts(version);
  for (const [i, part] of parts(value).entries()) {
    if (part !== current[i]) return part > current[i];
  }
  return false;
}

export function catalog(sources, version) {
  const entries = new Map();
  for (const [file, text] of sources) {
    if (isSource(file)) entries.set(file, readEntry(file, text.replaceAll('\r\n', '\n')));
  }
  const current = entries.get(roadmap);
  if (!current || current.status !== 'active' || !isReleaseVersion(version)) throw Error('缺少现行路线图或根包版本无效');
  for (const entry of entries.values()) {
    if (entry.version && newerThan(entry.version, version)) {
      throw Error(entry.path + ' 的文档基线高于根包版本 ' + version);
    }
    if (entry.stage && Number(entry.stage.slice(1)) > Number(current.stage.slice(1))) {
      throw Error(entry.path + ' 的基线超出当前阶段，计划目标请使用 targetStage');
    }
    const seen = new Set([entry.path]);
    let next = entry;
    while (next.supersededBy) {
      const target = next.supersededBy;
      if (seen.has(target)) throw Error(entry.path + ' 替代链成环 ' + target);
      seen.add(target);
      next = entries.get(target);
      if (!next) throw Error(entry.path + ' 找不到替代页 ' + target);
    }
    if (entry.supersededBy && next.status !== 'active') throw Error(entry.path + ' 替代链必须指向现行文档');
  }
  const order = [...topics.values()];
  const ranks = [...states.keys()];
  const documents = [...entries.values()].sort((a, b) =>
    order.indexOf(a.topic) - order.indexOf(b.topic) ||
    ranks.indexOf(a.status) - ranks.indexOf(b.status) ||
    (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { schemaVersion: 1, version, stage: current.stage, documents };
}

function plain(value) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replace(/[\\|\[\]*_`]/g, '\\$&');
}

function link(file) {
  return file.slice(5).split('/').map(encodeURIComponent).join('/');
}

export function render(index) {
  const lines = [
    '# CloseChat（clct）文档索引', '',
    '> 仓库版本 `' + index.version + '`，当前阶段 ' + index.stage + '。专题上次复核时的版本或阶段与此不同，会在标题后注明。', '>',
    '> 计划另列目标阶段。功能变更见对应版本的发行说明，隐私政策和服务条款以更新日期为准。', '',
    '[按任务查阅](README.md)　[机器索引](_meta/doc-index.json)', '',
    '<!-- 由 pnpm run docs:index 生成，请不要手动编辑喵。 -->', '',
  ];
  const grouped = Map.groupBy(index.documents, entry => entry.topic);
  for (const [name, group] of sections) {
    const links = Object.values(group).filter(topic => grouped.has(topic)).map(topic => '[' + topic + '](#' + topic + ')');
    if (links.length) lines.push('- **' + name + '**　' + links.join('　'));
  }
  lines.push('');
  for (const [topic, rows] of grouped) {
    lines.push('## ' + topic, '');
    const archive = topic === '历史归档';
    if (archive) lines.push('<details>', '<summary>查看历史原文及其后续文档</summary>', '');
    for (const item of rows) {
      const notes = [];
      if (item.status !== 'active') notes.push(states.get(item.status));
      if (item.version !== index.version || item.stage !== index.stage) {
        notes.push(...[item.version, item.stage].filter(Boolean));
      }
      if (item.targetStage) notes.push('目标 ' + item.targetStage);
      const label = notes.length ? '（' + notes.join('，') + '）' : '';
      const successor = item.supersededBy ? ' [后续文档](' + link(item.supersededBy) + ')' : '';
      lines.push('- [' + plain(item.title) + '](' + link(item.path) + ')' + label + '　' + plain(item.summary) + successor);
    }
    lines.push('');
    if (archive) lines.push('</details>', '');
  }
  lines.push('[返回文档入口](README.md)', '');
  return new Map([[markdown, lines.join('\n')], [json, JSON.stringify(index, null, 2) + '\n']]);
}
