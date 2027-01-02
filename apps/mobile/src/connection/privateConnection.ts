import { PrivateConnection } from "@t3tools/client-runtime/connection";
import { requireOptionalNativeModule } from "expo";
import Constants from "expo-constants";
import * as Device from "expo-device";

const native = requireOptionalNativeModule<{
  ports(): ReadonlyArray<number>;
  join(
    invitation: string,
    name: string,
  ): Promise<{ readonly port: number; readonly welcome: string }>;
  remove(port: number): Promise<void>;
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
  },
);
