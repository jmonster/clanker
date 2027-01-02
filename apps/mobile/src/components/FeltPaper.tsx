import { Image, StyleSheet, View } from "react-native";

import { useAppearancePreferences } from "../features/settings/appearance/AppearancePreferencesProvider";

const FELT = {
  light: require("../../../../assets/clanker/felt-light.webp"),
  dark: require("../../../../assets/clanker/felt-dark.webp"),
} as const;

/** Pixel Brite's paper. It lies over the app, because every list and row paints its own surface. */
export function FeltPaper() {
  const { themeAppearance, themeId } = useAppearancePreferences();
  if (themeId !== "pixel-brite") return null;
  return (
    <View pointerEvents="none" style={StyleSheet.absoluteFill}>
      <Image
        accessible={false}
        resizeMode="repeat"
        source={FELT[themeAppearance]}
        style={styles.felt}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  felt: { width: "100%", height: "100%", opacity: 0.8 },
});
