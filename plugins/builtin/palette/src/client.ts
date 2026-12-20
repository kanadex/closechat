import type { ClientManifest, Appearance } from '@closechat/plugin-sdk';

// Fluent expects a dark-to-light scale with the selected base at index 80.
export type BrandRamp = Record<10 | 20 | 30 | 40 | 50 | 60 | 70 | 80 | 90 | 100 | 110 | 120 | 130 | 140 | 150 | 160, string>;

function mixHex(from: string, to: string, ratio: number): string {
  const parse = (value: string) => [1, 3, 5].map(index => parseInt(value.slice(index, index + 2), 16));
  const a = parse(from);
  const b = parse(to);
  const mixed = a.map((value, index) => Math.round(value + (b[index]! - value) * ratio));
  return '#' + mixed.map(value => value.toString(16).padStart(2, '0')).join('');
}

export function brandRamp(base: string, shadow=0.78, highlight=0.86): BrandRamp {
  const levels = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120, 130, 140, 150, 160] as const;
  const ramp: Record<number, string> = {};
  for (const [index, level] of levels.entries()) {
    const ratio = index <= 7 ? (7 - index) / 7 : (index - 7) / 8;
    ramp[level] = mixHex(base, index <= 7 ? '#000000' : '#ffffff', index <= 7 ? ratio * shadow : ratio * highlight);
  }
  // Fluent's createLightTheme/createDarkTheme accept the 16-slot ramp shape.
  return ramp as unknown as BrandRamp;
}

/** The saved key predates the plugin. Keep it stable across upgrades and temporary deactivation. */
export function activate(manifest: ClientManifest): {appearance: Appearance} {
  const colors = manifest.client?.colors;
  if (!colors?.length) throw Error('palette_default_missing');
  const choices = colors.map(([id,label,color]) => ({
    id, label, color, ...(id==='ocean' ? {} : { ramp: brandRamp(color) }),
  }));
  return {
    appearance: {
      title: '强调色',
      hint: '选择后立即应用到按钮、开关、链接和选中状态。浅色和深色模式共用此选择，偏好只保存在当前浏览器。',
      choices,
      initial: choices[0]!.id,
    },
  };
}
