import { useAppearancePreferences } from "../features/settings/appearance/AppearancePreferencesProvider";
import type { HighlightScheme } from "./highlights";
import { HIGHLIGHTS_THEME_STYLES } from "./highlights.generated";

/** The code colors of the theme, or of its appearance if the theme has none. */
export function useHighlightScheme(): HighlightScheme {
  const { themeAppearance, themeId } = useAppearancePreferences();
  const scheme = `${themeId}-${themeAppearance}`;
  return Object.hasOwn(HIGHLIGHTS_THEME_STYLES, scheme)
    ? (scheme as HighlightScheme)
    : themeAppearance;
}
