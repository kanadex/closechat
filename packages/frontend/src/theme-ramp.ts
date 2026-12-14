/*
 * Fluent brand variants, low keys dark and high keys light, matching brandWeb. The light
 * theme draws brand [160] as its soft background and dark theme draws brand [20], so the
 * direction must stay the same for both modes; reversing it puts a dark bubble in light
 * mode and a light bubble in dark mode.
 */
export type BrandRamp = Record<10 | 20 | 30 | 40 | 50 | 60 | 70 | 80 | 90 | 100 | 110 | 120 | 130 | 140 | 150 | 160, string>;

function mixHex(from: string, to: string, ratio: number): string {
  const parse = (value: string) => [1, 3, 5].map(index => parseInt(value.slice(index, index + 2), 16));
  const a = parse(from);
  const b = parse(to);
  const mixed = a.map((value, index) => Math.round(value + (b[index]! - value) * ratio));
  return '#' + mixed.map(value => value.toString(16).padStart(2, '0')).join('');
}

export function brandRamp(base: string): BrandRamp {
  const levels = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120, 130, 140, 150, 160] as const;
  const ramp: Record<number, string> = {};
  for (const [index, level] of levels.entries()) {
    const ratio = index <= 7 ? (7 - index) / 7 : (index - 7) / 8;
    ramp[level] = mixHex(base, index <= 7 ? '#000000' : '#ffffff', index <= 7 ? ratio * 0.78 : ratio * 0.86);
  }
  // Fluent's createLightTheme/createDarkTheme accept the 16-slot ramp shape.
  return ramp as unknown as BrandRamp;
}
