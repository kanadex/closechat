/*
 * 搜索查询、倒排候选、区间与设备封包的离线契约。SQL 可见性与存储的
 * 实际行为另由隔离 MySQL 夹具覆盖。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { characters, indexTerms, matchSnapshot, matchText, overflowTerm, parseSearchCommand, queryTerms,
  type SnapshotTree } from '../../packages/api-server/src/search/matching.ts';
import { handleSocial, type SocialDeps } from '../../packages/api-server/src/social.ts';
import { EP } from '../../packages/shared/src/endpoints.ts';
import { defaultSearchPreferences, MAX_SEARCH_TEXT } from '../../packages/shared/src/protocol.ts';
import { sealMessage, openMessage } from '../../packages/shared/src/client-crypto.ts';
import { decodePlaintext, encodePlaintext, openMessage as unpack, sealMessage as pack } from '../../packages/shared/src/crypto.ts';
import { searchRoute } from '../../packages/frontend/src/route-path.ts';
import { databaseSchema } from '../../packages/api-server/src/schema.ts';
import { isPendingSearch, planSchema } from '../../packages/api-server/src/schema-reconcile.ts';

const match = (text: string, word: string, gap = 2) => matchText(text, characters(word), gap);

test('ordered matching uses actual gaps, repetitions and the best occurrence', () => {
  assert.deepEqual(match('我喜欢你', '我欢你')?.ranges, [[0, 1], [2, 4]]);
  assert.equal(match('我喜欢你', '我欢你', 0), undefined);
  assert.equal(match('我很很喜欢你', '我欢你'), undefined);
  assert.ok(match('我很很喜欢你', '我欢你', 6));
  assert.equal(match('你喜欢我', '我欢你'), undefined);
  assert.equal(match('喜欢', '欢欢'), undefined);
  assert.deepEqual(match('我很很欢你 我欢你', '我欢你')?.ranges, [[6, 9]]);
  assert.ok(match('今天我欢你', '我欢你')!.score > match('我喜欢你', '我欢你')!.score);
  assert.ok(match('我欢你', '我欢你')!.score > match('今天我欢你', '我欢你')!.score);
  assert.deepEqual(match('abc abbc', 'abbc', 0)?.ranges, [[4, 8]]);
  assert.equal(match('abc', '%'), undefined);
});

test('highlight boundaries survive surrogate pairs, combining characters and width folding', () => {
  assert.deepEqual(match('🌙Ａb我', 'ab我')?.ranges, [[2, 5]]);
  assert.deepEqual(match('e\u0301🙂文', 'é文')?.ranges, [[0, 2], [4, 5]]);
  assert.deepEqual(match('氏名㍿', '株式会社')?.ranges, [[2, 3]]);
  assert.deepEqual(match('测试🙂内容', '🙂内')?.ranges, [[2, 5]]);
});

test('bounded ordered search agrees with exhaustive small-string enumeration', () => {
  const words = (n: number) => Array.from({ length: 2 ** n }, (_, i) => i.toString(2).padStart(n, '0'));
  for (const haystack of words(6)) for (const term of words(3)) for (const gap of [0, 1, 2]) {
    let shortest = Infinity;
    for (let a = 0; a < 6; a++) for (let b = a + 1; b < 6; b++) for (let c = b + 1; c < 6; c++) {
      if (Math.max(c - b, b - a) > gap + 1) continue;
      if (haystack[a]! + haystack[b] + haystack[c] === term) shortest = Math.min(shortest, c - a + 1);
    }
    const ranges = match(haystack, term, gap)?.ranges;
    assert.equal(ranges ? ranges.at(-1)![1] - ranges[0]![0] : Infinity, shortest);
    if (ranges) assert.equal(ranges.map(([a, b]) => haystack.slice(a, b)).join(''), term);
  }
});

test('a group never joins different children and never follows a closed fourth layer', () => {
  const leaf = (text: string, nested?: SnapshotTree) => ({ text, name: 'peer', at: 10, ...(nested ? { nested } : {}) });
  const node = (child: SnapshotTree) => ({ items: [leaf('摘要', child)] });
  const tree = { items: [leaf('我喜欢你'), leaf('我欢你')] };
  assert.equal(matchSnapshot({ items: [leaf('我'), leaf('欢你')] }, characters('我欢你'), 2), undefined);
  const found = matchSnapshot(node(node(tree)), characters('我欢你'), 2);
  assert.deepEqual(found?.snapshot.path, [0, 0, 1]);
  assert.equal(found?.snapshot.matches, 2);
  assert.equal(matchSnapshot(node(node(node(tree))), characters('我欢你'), 2), undefined);
  const key = randomBytes(32);
  const terms = indexTerms(key, '', node(node(tree)));
  assert.ok(queryTerms(key, characters('我欢你')).every(term => terms.some(token => token.equals(term))));
  assert.equal(indexTerms(key, '', node(node(node(tree)))).length, 0);
  assert.equal(indexTerms(key, '我我我').length, 1);
  assert.notDeepEqual(indexTerms(key, '我'), indexTerms(randomBytes(32), '我'));
  const long = Array.from({ length: 520 }, (_, i) => String.fromCodePoint(0x4e00 + i)).join('');
  assert.deepEqual(indexTerms(key, long), [overflowTerm]);
});

test('route and command validators reject bad scopes and account injection', () => {
  const id = randomUUID();
  assert.deepEqual(searchRoute('/messages/search/records/' + id), { scope: 'records', conversation: id });
  assert.deepEqual(searchRoute('/messages/search/contacts'), { scope: 'contacts' });
  assert.equal(searchRoute('/messages/search/contacts/' + id), undefined);
  assert.equal(searchRoute('/messages/search/records/abc'), undefined);
  const q = { action: 'query', text: 'a', scope: 'all' };
  assert.deepEqual(parseSearchCommand(q), q);
  for (const input of [null, {}, { ...q, text: ' ' }, { ...q, text: 'a'.repeat(MAX_SEARCH_TEXT + 1) },
    { ...q, scope: 'hits' }, { ...q, conversation: id }, { ...q, cursor: 'next' },
    { action: 'remember', conversation: 'no' }, { action: 'clear', account_id: id },
    { action: 'configure', preferences: { ...defaultSearchPreferences, gap: 99 } }]) {
    assert.equal(parseSearchCommand(input), null);
  }
  const schema = planSchema('mysql', databaseSchema.business, new Map());
  assert.deepEqual(schema.actions.filter(isPendingSearch).map(item => item.table), ['search_terms', 'search_accounts']);
  assert.equal(isPendingSearch({ table: 'search_terms', sql: 'ALTER TABLE search_terms DROP COLUMN seq' }), false);
});

test('device packets are directional and errors never expose the term or plaintext response', async () => {
  const key = randomBytes(256), account = randomUUID(), deviceId = randomUUID();
  const text = '只在设备内可见';
  const command = { action: 'query', text, scope: 'all' };
  const payload = new TextEncoder().encode(JSON.stringify({ type: 'search', command }));
  const ciphertext = Buffer.from(await sealMessage(key, payload, 'client-to-server')).toString('base64');
  const header = { timestamp: Math.floor(Date.now() / 1000), seqNo: 0, salt: 0n, sessionId: 0n, msgId: 0n };
  let calls = 0;
  const deps = {
    searchLimit: async () => ({ allowed: true }),
    store: {
      openFromDevice: async (id: string, bytes: Buffer) => {
        assert.equal(id, deviceId);
        return decodePlaintext(unpack(key, bytes, 'client-to-server'));
      },
      search: { ready: true, run: async (id: string, value: unknown) => {
        assert.equal(id, account);
        assert.deepEqual(value, command);
        calls++;
        return { contacts: [{ username: text }], records: [], hits: [] };
      } },
    },
    sealForDevice: async (id: string, bytes: Buffer) => {
      assert.equal(id, deviceId);
      return pack(key, encodePlaintext(header, bytes), 'server-to-client').toString('base64');
    },
  } as unknown as SocialDeps;
  async function run(body: unknown, ports = deps) {
    const ctx = { path: EP.search, method: 'POST', set() {}, state: { requestId: 'fixture' },
      request: { body, ip: '127.0.0.1' }, body: {} as { code: string | number; data: { ciphertext: string } } };
    await handleSocial(ctx, ports, { sub: account, deviceId });
    assert.ok(!JSON.stringify(ctx.body).includes(text));
    return ctx.body;
  }
  const result = await run({ ciphertext });
  assert.deepEqual(Object.keys(result.data), ['ciphertext']);
  const bytes = Buffer.from(result.data.ciphertext, 'base64');
  assert.ok(new TextDecoder().decode(await openMessage(key, bytes, 'server-to-client')).includes(text));
  await assert.rejects(openMessage(randomBytes(256), bytes, 'server-to-client'));
  assert.equal((await run(command)).code, 'invalid_search');
  assert.equal((await run({ ciphertext: 'broken' })).code, 'invalid_search');
  assert.equal((await run({ ciphertext }, { ...deps, searchLimit: async () => ({ allowed: false }) })).code, 'rate_limited');
  assert.equal(calls, 1);
  await assert.rejects(run({ ciphertext }, { ...deps, sealForDevice: async () => { throw new Error('seal failed'); } }), /seal failed/);
});
