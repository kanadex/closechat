import test from 'node:test';
import assert from 'node:assert/strict';
import {inspect,protect} from '../src/server.ts';
import {selection} from '../src/client.ts';

test('only tagged incoming messages and the assigned device qualify',async()=>{
  const settings={owner:'alice',proof:'verifier',device:'desk',tag:'审核'};
  const facts={settings,sender:'bob',text:'[审核] 内容'};
  assert.ok(inspect(facts));
  assert.ok(!inspect({...facts,sender:'alice'}));
  assert.ok(!inspect({...facts,text:'转述 [审核]'}));
  const call=async(method,args)=>{
    if(method==='load')return {settings:JSON.stringify(settings)};
    if(method==='verify')return args.secret==='correct';
    if(method==='selection')return [{seq:1,content:{text:facts.text}}];
    throw Error('unexpected');
  };
  const run=(deviceRef,secret,authorized=false)=>protect({account:'alice',deviceRef,authorized,command:{action:'readMail',secret}},call);
  await assert.rejects(run('phone','correct'),/access_denied/);
  await assert.rejects(run('desk','wrong'),/access_denied/);
  await assert.rejects(run('desk','correct',true),/access_denied/);
  assert.equal((await run('desk','correct')).rows[0].text,facts.text);
  assert.deepEqual(selection({id:'a.b',rows:[{seq:1,protected_by:'a.b'},{seq:2,protected_by:'other.id'}]}).locked,[1]);
});
