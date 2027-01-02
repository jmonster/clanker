import { privateDeviceNotices } from "@t3tools/client-runtime/private-device-notices";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
} from "@t3tools/client-runtime/state/runtime";
import { AuthAccessWriteScope } from "@t3tools/contracts/auth";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg, useMessages } from "gt-react";
import { useEffect, useEffectEvent, useRef } from "react";

import { useEnvironments } from "../state/environments";
import { privateConnection } from "../state/privateConnection";
import { useEnvironmentQuery } from "../state/query";
import { useEnvironmentsWithScope } from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";
import { toastManager } from "./ui/toast";
import { stackedThreadToast } from "./ui/toastHelpers";

/** Asks about devices that wait to connect by Pixel Brite Link, and tells of those that let themselves in. */
export function PrivateDeviceCoordinator() {
  const { environments } = useEnvironments();
  const connected = environments.filter(
    ({ connection, serverConfig }) =>
      connection.phase === "connected" && serverConfig?.environment.capabilities.privateConnection,
  );
  const managed = useEnvironmentsWithScope(connected, AuthAccessWriteScope);
  return connected
    .filter(({ environmentId }) => managed.has(environmentId))
    .map(({ environmentId, label }) => (
      <PrivateDeviceToasts key={environmentId} environmentId={environmentId} label={label} />
    ));
}

function PrivateDeviceToasts({
  environmentId,
  label,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}) {
  const m = useMessages();
  const { data: state } = useEnvironmentQuery(
    privateConnection.state({ environmentId, input: {} }),
    m,
  );
  const answer = useAtomCommand(privateConnection.answer, { reportFailure: false });
  const toasts = useRef(new Map<string, string>());

  const show = useEffectEvent((current: NonNullable<typeof state>) => {
    const notices = privateDeviceNotices(current, label, m);
    const keyOf = (notice: (typeof notices)[number]) => `${notice.deviceId}:${notice.isWaiting}`;
    const wanted = new Set(notices.map(keyOf));
    for (const [key, toastId] of toasts.current) {
      if (wanted.has(key)) continue;
      toastManager.close(toastId);
      toasts.current.delete(key);
    }
    for (const notice of notices) {
      const key = keyOf(notice);
      if (toasts.current.has(key)) continue;
      const reply = async (allow: boolean) => {
        const result = await answer({
          environmentId,
          input: { deviceId: notice.deviceId, allow },
        });
        if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: m(msg("Could not change Pixel Brite Link")),
            description: atomCommandFailureMessage(result, m),
          }),
        );
      };
      // It stays until the server says that the question is settled, here or on another device.
      const toastId = toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: notice.title,
          description: notice.message,
          timeout: 0,
          actionProps: { children: notice.allow, onClick: () => void reply(true) },
          data: {
            hideCopyButton: true,
            secondaryActionProps: { children: notice.refuse, onClick: () => void reply(false) },
          },
        }),
      );
      toasts.current.set(key, toastId);
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens and closes imperative toastManager toasts to match the devices in question
  useEffect(() => {
    if (state !== null) show(state);
  }, [state]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes this environment's imperative toasts when it goes away
  useEffect(() => {
    const shown = toasts.current;
    return () => {
      for (const toastId of shown.values()) toastManager.close(toastId);
      shown.clear();
    };
  }, []);

  return null;
}
