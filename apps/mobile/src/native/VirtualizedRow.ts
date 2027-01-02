import { requireNativeView } from "expo";
import { Platform, View, type ViewProps } from "react-native";
import Animated from "react-native-reanimated";

export const VirtualizedRow =
  Platform.OS === "ios" ? requireNativeView<ViewProps>("T3NativeControls", "VirtualizedRow") : View;

export const AnimatedVirtualizedRow = Animated.createAnimatedComponent(VirtualizedRow);
