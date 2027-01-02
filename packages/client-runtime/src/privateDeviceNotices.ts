import type { PrivateConnectionState } from "@t3tools/contracts/privateConnection";
import { type M, msg } from "gt-i18n";

/** What the user is asked about a device that came by the pass from their iCloud Keychain. */
export interface PrivateDeviceNotice {
  readonly deviceId: string;
  /** The device waits for the answer. One that doesn't wait is in already. */
  readonly isWaiting: boolean;
  readonly title: string;
  readonly message: string;
  readonly allow: string;
  readonly refuse: string;
}

export function privateDeviceNotices(
  { devices, waiting = [] }: Pick<PrivateConnectionState, "devices" | "waiting">,
  environment: string,
  m: M,
): ReadonlyArray<PrivateDeviceNotice> {
  return [
    ...waiting.map(({ id, name }) => ({
      deviceId: id,
      isWaiting: true,
      title: m(msg`${{ device: name }} wants to connect to ${{ environment }}`),
      message: m(
        msg(
          "It uses your Apple Account. Allow it only if it's yours and you are setting it up now.",
        ),
      ),
      allow: m(msg("Allow")),
      refuse: m(msg("Don't allow")),
    })),
    ...devices
      .filter((device) => device.isNew === true && device.isThis !== true)
      .map(({ id, name }) => ({
        deviceId: id,
        isWaiting: false,
        title: m(msg`${{ device: name }} connected to ${{ environment }}`),
        message: m(
          msg(
            "It uses your Apple Account. If you don't know it, remove it here and from your Apple Account.",
          ),
        ),
        allow: m(msg("It's mine")),
        refuse: m(msg("Remove")),
      })),
  ];
}
