import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { activate, brandRamp } from '../src/client.ts';

test('the palette preserves the ids and uses its own dark and light variants',()=>{
  const manifest=JSON.parse(readFileSync(new URL('../manifest.json',import.meta.url)));
  const {appearance}=activate(manifest);
  assert.equal(appearance.initial,'ocean');
  assert.equal(appearance.choices.length,6);
  assert.equal(manifest.client.surfaces?.[0]?.slot,'appearance.accent');
  for (const choice of appearance.choices) {
    const ramp=brandRamp(choice.color);
    assert.equal(ramp[80],choice.color);
    assert.notEqual(ramp[20],ramp[160]);
  }
  assert.throws(()=>activate({...manifest,client:{colors:[]}}));
});
