/* eslint-disable @typescript-eslint/no-require-imports */
import type { FontFamily, FontWeight } from './tokens';

/**
 * The app's typeface (tools/gen-ui-fonts.py): Google Sans Flex, as on the website, with ₦ and a few
 * signs from Inter. Load with useFonts({ ...sansFonts }) in the app's root layout.
 */
export const sansFonts = {
  Sans_400: require('./fonts/sans/sans-400.ttf') as number,
  Sans_500: require('./fonts/sans/sans-500.ttf') as number,
  Sans_600: require('./fonts/sans/sans-600.ttf') as number,
  Sans_700: require('./fonts/sans/sans-700.ttf') as number,
  Sans_800: require('./fonts/sans/sans-800.ttf') as number,
};

// Android needs one family name per weight, loaded in the app's root layout with useFonts.
const families: Record<FontFamily, Partial<Record<FontWeight, string>>> = {
  ui: { 400: 'Sans_400', 500: 'Sans_500', 600: 'Sans_600', 700: 'Sans_700', 800: 'Sans_800' },
  display: { 600: 'Sans_600', 800: 'Sans_800' },
  reading: { 400: 'Literata_400Regular', 600: 'Literata_600SemiBold' },
};

/** Font family name for a weight: the nearest one loaded. */
export function fontFamily(family: FontFamily, weight: FontWeight, italic = false): string {
  if (family === 'reading' && italic) return 'Literata_400Regular_Italic';
  const table = families[family];
  return (
    table[weight] ??
    table[
      (Object.keys(table).map(Number) as FontWeight[]).sort(
        (a, b) => Math.abs(a - weight) - Math.abs(b - weight),
      )[0]!
    ]!
  );
}
