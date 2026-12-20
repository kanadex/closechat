import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {test} from 'node:test';
import {run} from '../src/client.ts';
import {activate, command} from '../src/server.ts';

test('Unicode, line endings and server acceptance boundary',()=>{
  assert.equal(run('🌸\r\na'),'3 个字符，2 行');
  assert.equal(activate({length:501,images:0,forwarded:false}),false);
  assert.equal(activate({length:500,images:0,forwarded:false}),true);
  assert.equal(activate({length:501,images:0,forwarded:true}),true);
});

test('server command accumulates state per account and rejects unknown commands',()=>{
  assert.deepEqual(command('remember',{text:'🌸\r\na'},null),{output:'已记录 3 个字符，服务端累计 3',state:{total:3,next:0}});
  assert.deepEqual(command('remember',{text:'abcd'},{total:3,next:0}),{output:'已记录 4 个字符，服务端累计 7',state:{total:7,next:0}});
  assert.throws(()=>command('other',{text:'x'},null));
});

test('archive writes one declared row and logs through the host bridge',()=>{
  const calls=[],logs=[];
  const host={now:123456,log(level,message){logs.push({level,message})},
    tables:{insert(input){calls.push(input);return {inserted:1}}}};
  const result=command('archive',{text:'abc'},{total:2,next:4},host);
  assert.deepEqual(calls,[{table:'records',rows:[{id:'run-5',chars:3,total:5,recorded_at:123456}]}]);
  assert.deepEqual(logs,[{level:'info',message:'统计记录已保存'}]);
  assert.deepEqual(result,{output:'已保存第 5 条统计记录，累计 5',state:{total:5,next:5}});
  const fromForm=command('archive',{values:{text:'xy'}},{total:0,next:0},host);
  assert.equal(fromForm.output,'已保存第 1 条统计记录，累计 2');
});

test('manifest declares a message action bound to a server command',()=>{
  const manifest=JSON.parse(readFileSync(new URL('../manifest.json',import.meta.url)));
  assert.deepEqual(manifest.client.actions,[{command:'remember',label:'记录字数',slot:'message.context'}]);
  assert.ok(manifest.permissions.includes('ui.action.v1'));
  assert.equal(manifest.client.forms[0].action,'archive');
  assert.equal(manifest.client.forms[0].fields[0].required,true);
});
