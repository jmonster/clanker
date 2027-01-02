import { Box, DropdownMenu, RNHostView } from "@expo/ui/jetpack-compose";
import { fillMaxSize } from "@expo/ui/jetpack-compose/modifiers";
import { StyleSheet } from "react-native";

import { NativeThemeHost } from "../../components/ui/NativeThemeHost.android";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import type { ChatUsagePopoverProps } from "./ChatUsagePopover";

export function ChatUsagePopover(props: ChatUsagePopoverProps) {
  const { themeVariables: colors } = useAppearancePreferences();
  return (
    <NativeThemeHost ignoreSafeAreaKeyboardInsets style={StyleSheet.absoluteFill}>
      <DropdownMenu expanded onDismissRequest={props.onClose} color={colors["--color-card-alt"]}>
        <DropdownMenu.Trigger>
          <Box modifiers={[fillMaxSize()]} />
        </DropdownMenu.Trigger>
        <DropdownMenu.Items>
          <RNHostView matchContents>{props.children}</RNHostView>
        </DropdownMenu.Items>
      </DropdownMenu>
    </NativeThemeHost>
  );
}
