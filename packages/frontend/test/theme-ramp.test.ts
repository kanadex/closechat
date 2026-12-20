import assert from 'node:assert/strict';
import { test } from 'node:test';
import { brandRamp } from '../../../plugins/builtin/palette/src/client.ts';

const bases = ['#0f6cbd', '#038387', '#8764b8', '#c2397d', '#bc4b09', '#2e8b57'];
const luma = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map(index => parseInt(hex.slice(index, index + 2), 16));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};

test('brand ramps stay dark at low keys and light at high keys in both themes', () => {
  for (const base of bases) {
    const ramp = brandRamp(base);
    assert.equal(ramp[80], base, 'the base color is key 80 for ' + base);
    assert.ok(luma(ramp[10]) < luma(ramp[80]), 'key 10 is darker than the base for ' + base);
    assert.ok(luma(ramp[80]) < luma(ramp[160]), 'key 160 is lighter than the base for ' + base);
    // lightColor.js maps colorBrandBackground2 to brand[160] and darkColor.js to brand[20].
    assert.ok(luma(ramp[160]) > 180, 'light bubble background is soft and light for ' + base);
    assert.ok(luma(ramp[20]) < 80, 'dark bubble background is deep for ' + base);
  }
});
