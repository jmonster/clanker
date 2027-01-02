import {
  PrivateConnection,
  PrivateConnectionPasses,
  SharedSettings,
} from "@t3tools/client-runtime/connection";
import * as Layer from "effect/Layer";
import { requireOptionalNativeModule } from "expo";
import Constants from "expo-constants";
import * as Device from "expo-device";

import { readSharedItems, subscribeSharedItems } from "../lib/sharedKeychain";

const native = requireOptionalNativeModule<{
  ports(): ReadonlyArray<number>;
  join(
    invitation: string,
    name: string,
  ): Promise<{ readonly port: number; readonly welcome: string }>;
  remove(port: number): Promise<void>;
  update(invitation: string): Promise<void>;
}>("PixelBriteLink");

/** iOS tells an app only "iPhone", so the model says more. One that is newer than this app is a code. */
const deviceName = () => {
  const name = Constants.deviceName?.trim();
  if (name && name !== "iPhone" && name !== "iPad") return name;
  const model = Device.modelName?.trim();
  return model && !model.includes(",") ? model : name || "iPhone";
};

export const privateConnection = PrivateConnection.make(
  native && {
    ports: () => native.ports(),
    join: (invitation) => native.join(invitation, deviceName()),
    remove: (port) => native.remove(port),
    update: (invitation) => native.update(invitation),
  },
);

const PASSES = "Clanker Pass";

/** What this app shares with the user's other devices through iCloud Keychain. */
export const layerICloud = Layer.merge(
  PrivateConnectionPasses.layer(privateConnection, {
    read: () => readSharedItems(PASSES),
    subscribe: (listener) => subscribeSharedItems(PASSES, listener),
  }),
  SharedSettings.layer(async () => (await import("./sharedSettings")).sharedSettings),
);
