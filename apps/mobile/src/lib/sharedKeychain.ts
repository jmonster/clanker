import { requireOptionalNativeModule } from "expo";
import Constants from "expo-constants";
import { Platform } from "react-native";

import { subscribeAppActive } from "./appState";

const native = requireOptionalNativeModule<{
  sharedItems?(service: string): Promise<ReadonlyArray<string>>;
  shareItem?(service: string, account: string, value: string): Promise<void>;
  addListener?(
    event: "sharedItemsChange",
    listener: (event: { readonly service: string }) => void,
  ): { remove(): void };
}>("T3NativeControls");

/** Whether this build shares settings, connections and alerts with the user's devices by iCloud. */
export const usesICloud = () =>
  Platform.OS === "ios" && Constants.expoConfig?.extra?.iCloud === true;

/** Every item of a kind that the user's phones and Macs share through iCloud Keychain. */
export const readSharedItems = async (service: string): Promise<ReadonlyArray<string>> =>
  (await native?.sharedItems?.(service)) ?? [];

export const shareItem = async (service: string, account: string, value: string) => {
  await native?.shareItem?.(service, account, value);
};

/** Tells of each change that iCloud brings to a kind of item, or that this device makes. */
export const subscribeSharedItems = (service: string, listener: () => void) => {
  if (!usesICloud()) return () => {};
  const changes = native?.addListener?.("sharedItemsChange", (event) => {
    if (event.service === service) listener();
  });
  // A suspended app hears nothing.
  const stopActive = subscribeAppActive(listener);
  return () => {
    changes?.remove();
    stopActive();
  };
};
