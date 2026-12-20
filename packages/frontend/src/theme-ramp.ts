// The host maps validated brand variants to Fluent themes. The palette owns the color algorithm.
import { createDarkTheme, createLightTheme, webDarkTheme, webLightTheme, type Theme } from '@fluentui/react-components';
import type { AccentChoice } from '../../plugin-loader/registry.ts';

export function themeFor(accent: string, isDark: boolean, options: AccentChoice[]): Theme {
  const ramp = options.find(option => option.id === accent)?.ramp;
  if (!ramp) return isDark ? webDarkTheme : webLightTheme;
  return isDark ? createDarkTheme(ramp) : createLightTheme(ramp);
}
