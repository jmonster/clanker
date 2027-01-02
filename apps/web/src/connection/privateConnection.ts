import {
  PrivateConnection,
  PrivateConnectionPasses,
  SharedSettings,
} from "@t3tools/client-runtime/connection";
import * as Layer from "effect/Layer";

const bridge = typeof window === "undefined" ? undefined : window.desktopBridge;

export const privateConnection = PrivateConnection.make(bridge?.privateConnection ?? null);

/** What this app shares with the user's other devices through iCloud Keychain. */
export const layerICloud = Layer.merge(
  PrivateConnectionPasses.layer(privateConnection, {
    read: async () => (await bridge?.getPrivateConnectionPasses?.()) ?? [],
    subscribe: (listener) =>
      bridge?.onSharedItemsChange?.((kind) => {
        if (kind === "Clanker Pass") listener();
      }) ?? (() => {}),
  }),
  bridge?.getSharedSettings === undefined
    ? Layer.empty
    : SharedSettings.layer(async () => (await import("./sharedSettings")).sharedSettings),
);
