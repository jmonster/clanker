import {
  BUILT_IN_THEMES,
  getAppThemeColors,
  getThemeColorsForAppearance,
  LEGACY_T3_CHAT_DARK_THEME_ID,
  LEGACY_THEME_ID_ALIASES,
  RESERVED_THEME_IDS,
  type ThemeColors,
} from "@t3tools/shared/themePalettes";

const appearances = ["light", "dark"] as const;

const splash = (colors: ThemeColors) => ({
  background: colors.canvas,
  foreground: colors.text,
  accent: colors.accent,
  chrome: colors.chrome,
});

export function renderBootThemes(html: string): string {
  const defaults = Object.fromEntries(
    appearances.map((appearance) => [appearance, splash(getAppThemeColors(appearance))]),
  );
  const builtIns = Object.fromEntries(
    BUILT_IN_THEMES.map((theme) => [
      theme.id,
      {
        appearance: theme.appearance,
        palettes: Object.fromEntries(
          appearances.flatMap((appearance) => {
            const colors = getThemeColorsForAppearance(theme, appearance);
            return colors ? [[appearance, splash(colors)]] : [];
          }),
        ),
      },
    ]),
  );
  const css = appearances.map((appearance) => {
    const colors = getAppThemeColors(appearance);
    const selector = appearance === "dark" ? "html.dark" : "html";
    return `${selector} { --boot-default-background: ${colors.canvas}; --boot-default-foreground: ${colors.text}; --boot-default-lamp: ${colors.update}; }`;
  });
  return html
    .replace("__APP_BOOT_THEME_COLOR__", getAppThemeColors("dark").chrome)
    .replace("/* app boot colors */", css.join("\n"))
    .replace(
      "__APP_BOOT_THEMES__",
      JSON.stringify({
        defaults,
        builtIns,
        aliases: LEGACY_THEME_ID_ALIASES,
        legacyDarkThemeId: LEGACY_T3_CHAT_DARK_THEME_ID,
        reserved: [...RESERVED_THEME_IDS],
      }),
    );
}
