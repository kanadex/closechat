import assert from 'node:assert/strict';

export function command(name) {
  if(name==='exists')return {ready:true};
  if(name==='review')return {tag:'签收',assigned:false};
  if(name==='assign')return {};
  throw Error('unknown operation');
}
export async function surface({frame,events}) {
  const secret=frame.getByLabel('签收口令');
  await secret.fill('fixture-approval');
  await frame.getByRole('button',{name:'验证'}).click();
  const tag=frame.getByLabel('行首标记');
  await tag.waitFor();
  assert.equal(await tag.inputValue(),'签收');
  assert.equal(await secret.inputValue(),'');
  await tag.fill('待阅');
  await frame.getByRole('button',{name:'保存并指定本机'}).click();
  await frame.getByText('已保存',{exact:true}).waitFor();
  const saved=events.find(event=>event.method==='settings.run');
  assert.equal(saved.args.name,'assign');
  assert.deepEqual(saved.args.input,{tag:'待阅'});
  assert.ok(events.some(event=>event.method==='settings.lock'));
  assert.ok(await frame.locator('body').evaluate(node=>node.scrollWidth<=innerWidth));
}
