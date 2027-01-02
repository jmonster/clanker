import {
  type PrivateDeviceNotice,
  privateDeviceNotices,
} from "@t3tools/client-runtime/private-device-notices";
import { atomCommandFailureMessage } from "@t3tools/client-runtime/state/runtime";
import { AuthAccessWriteScope } from "@t3tools/contracts/auth";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg, useMessages } from "gt-react-native";
import { useEffect, useEffectEvent } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { useEnvironments } from "../../state/environments";
import { privateConnection } from "../../state/privateConnection";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { createApprovalPromptQueue } from "./connectDeviceApproval";

interface Question extends PrivateDeviceNotice {
  /** Keys the queue. */
  readonly pairingLinkId: string;
  readonly environmentId: EnvironmentId;
  readonly answer: (allow: boolean) => Promise<void>;
}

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
      <PrivateDeviceQuestions key={environmentId} environmentId={environmentId} label={label} />
    ));
}

const questions = createApprovalPromptQueue<Question>((question, done) => {
  const reply = (allow: boolean) => () => void question.answer(allow).then(() => done("done"));
  Dialog.alert(
    question.title,
    question.message,
    [
      {
        text: question.refuse,
        style: question.isWaiting ? "default" : "destructive",
        onPress: reply(false),
      },
      { text: question.allow, onPress: reply(true) },
    ],
    // Another dialog took the screen; the question comes again on the next update.
    { cancelable: false, onDismiss: () => done("later") },
  );
});

function PrivateDeviceQuestions({
  environmentId,
  label,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}) {
  const m = useMessages();
  const { data: state } = useEnvironmentQuery(
    privateConnection.state({ environmentId, input: {} }),
  );
  const answer = useAtomCommand(privateConnection.answer, { reportFailure: false });

  const ask = useEffectEvent((current: NonNullable<typeof state>) => {
    const notices = privateDeviceNotices(current, label, m).map((notice) => ({
      ...notice,
      pairingLinkId: `${environmentId}:${notice.deviceId}:${notice.isWaiting}`,
      environmentId,
      answer: async (allow: boolean) => {
        const result = await answer({
          environmentId,
          input: { deviceId: notice.deviceId, allow },
        });
        if (result._tag === "Failure") {
          Dialog.alert(
            m(msg("Could not change Pixel Brite Link")),
            atomCommandFailureMessage(result, m),
          );
        }
      },
    }));
    const open = new Set(notices.map(({ pairingLinkId }) => pairingLinkId));
    // Those that were answered on another device, or gave up.
    questions.drop(
      (question) => question.environmentId === environmentId && !open.has(question.pairingLinkId),
    );
    questions.offer(notices);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a device in question opens a native alert
  useEffect(() => {
    if (state !== null) ask(state);
  }, [state]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drops this environment's queued questions when it goes away
  useEffect(
    () => () => questions.drop((question) => question.environmentId === environmentId),
    [environmentId],
  );

  return null;
}
