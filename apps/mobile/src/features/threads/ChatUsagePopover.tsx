import { Popover, RNHostView, Spacer } from "@expo/ui/swift-ui";
import { accessibilityHidden, frame } from "@expo/ui/swift-ui/modifiers";
import type { ReactElement } from "react";
import { StyleSheet } from "react-native";

import { NativeThemeHost } from "../../components/ui/NativeThemeHost";

export interface ChatUsagePopoverProps {
  readonly onClose: () => void;
  readonly children: ReactElement;
}

/** Mounted while open, over the rings it points at. */
export function ChatUsagePopover(props: ChatUsagePopoverProps) {
  return (
    <NativeThemeHost style={StyleSheet.absoluteFill}>
      <Popover
        isPresented
        onIsPresentedChange={(presented) => {
          if (!presented) props.onClose();
        }}
      >
        <Popover.Trigger>
          <Spacer
            modifiers={[frame({ maxWidth: Infinity, maxHeight: Infinity }), accessibilityHidden()]}
          />
        </Popover.Trigger>
        <Popover.Content>
          <RNHostView matchContents>{props.children}</RNHostView>
        </Popover.Content>
      </Popover>
    </NativeThemeHost>
  );
}
