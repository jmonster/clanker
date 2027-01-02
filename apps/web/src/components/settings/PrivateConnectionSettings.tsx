import {
  type AtomCommandResult,
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  PrivateConnectionDevice,
  PrivateConnectionInvitation,
  PrivateConnectionSettings as Settings,
} from "@t3tools/contracts/privateConnection";
import * as DateTime from "effect/DateTime";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useClientSettings } from "~/hooks/useSettings";
import { privateConnection } from "~/state/privateConnection";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { textDirection } from "../../textDirection";
import { formatShortTimestamp } from "../../timestampFormat";
import { ConnectionStatusDot } from "../ConnectionStatusDot";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { QRCodeSvg } from "../ui/qr-code";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { ITEM_ROW_CLASSNAME, ITEM_ROW_INNER_CLASSNAME } from "./itemRows";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function PrivateConnectionSettings({
  environmentId,
  canWrite,
}: {
  readonly environmentId: EnvironmentId;
  readonly canWrite: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const section = useSearchableSetting()("private-connection");
  const { data: state, error } = useEnvironmentQuery(
    privateConnection.state({ environmentId, input: {} }),
    m,
  );
  const configure = useAtomCommand(privateConnection.configure, "configure private connection");
  const invite = useAtomCommand(privateConnection.invite, "invite private device");
  const remove = useAtomCommand(privateConnection.remove, "remove private device");
  const [busy, setBusy] = useState(false);
  const [invited, setInvited] = useState<{
    readonly invitation: PrivateConnectionInvitation;
    readonly devicesBefore: number;
  } | null>(null);

  if (state === null) {
    return (
      <SettingsSection {...section}>
        <SettingsRow
          title={
            error === null ? gt`Loading Pixel Brite Link…` : gt`Could not load Pixel Brite Link`
          }
          description={error ?? undefined}
        />
      </SettingsSection>
    );
  }

  const run = async <A, E>(command: Promise<AtomCommandResult<A, E>>) => {
    setBusy(true);
    const result = await command;
    setBusy(false);
    if (result._tag === "Success") return result;
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not change Pixel Brite Link`,
          description: atomCommandFailureMessage(result, m),
        }),
      );
    }
    return null;
  };
  const change = (settings: Partial<Settings>) =>
    run(
      configure({
        environmentId,
        input: {
          enabled: state.enabled,
          relays: state.relays,
          relayTraffic: state.relayTraffic,
          ...settings,
        },
      }),
    );
  const addDevice = async () => {
    const result = await run(invite({ environmentId, input: {} }));
    if (result) setInvited({ invitation: result.value, devicesBefore: state.devices.length });
  };
  const removeDevice = async (device: PrivateConnectionDevice) => {
    const confirmed = await (requestConfirmDialog(
      gt`Remove ${{ device: device.name }}? It is signed out and disconnected until you add it again.`,
      { variant: "destructive" },
    ) ?? Promise.resolve(false));
    if (confirmed) await run(remove({ environmentId, input: { deviceId: device.id } }));
  };

  return (
    <SettingsSection
      {...section}
      description={
        <T>
          <a
            className="underline underline-offset-2"
            href="https://pixelbrite.site"
            target="_blank"
            rel="noreferrer"
          >
            Pixel Brite Link
          </a>{" "}
          connects your phones and computers directly to this machine, without an account. It is
          end-to-end encrypted: only the two ends can read what they send, even when a relay has to
          carry it. T3's tunnel goes through Cloudflare, which decrypts your traffic on the way.
        </T>
      }
      headerAction={
        canWrite && state.enabled && state.problem === null ? (
          <Button size="xs" variant="outline" disabled={busy} onClick={() => void addDevice()}>
            <T>Add device</T>
          </Button>
        ) : null
      }
    >
      <SettingsRow
        title={gt`Allow Pixel Brite Link`}
        status={
          state.problem === "not_installed"
            ? gt`This machine doesn't have the pixelbrite-link program.`
            : state.problem === "stopped"
              ? gt`The connection stopped and is starting again. The server log has details.`
              : undefined
        }
        control={
          <Switch
            checked={state.enabled}
            disabled={!canWrite || busy}
            aria-label={gt`Allow Pixel Brite Link`}
            onCheckedChange={(enabled) => void change({ enabled })}
          />
        }
      />
      <SettingsRow
        title={gt`Relays`}
        description={gt`Iroh relays, one address per line. They introduce your devices to this machine from other networks, so that they can connect directly. Without one, a device may connect only on this machine's network. T3 Code starts with the public relays of Iroh's makers.`}
      >
        <div className="mt-3 max-w-2xl pb-3.5">
          <Textarea
            key={state.relays.join("\n")}
            aria-label={gt`Relays`}
            autoCapitalize="none"
            disabled={!canWrite || busy}
            defaultValue={state.relays.join("\n")}
            onBlur={(event) => {
              const relays = event.target.value.split(/\s+/).filter((relay) => relay !== "");
              if (relays.join() !== state.relays.join()) void change({ relays });
            }}
            placeholder="https://relay.example.com"
            rows={4}
            spellCheck={false}
          />
        </div>
      </SettingsRow>
      {state.relays.length > 0 ? (
        <SettingsRow
          title={gt`Send traffic through relays`}
          description={gt`Relays carry the encrypted traffic while there is no direct path. They can't read it. Off: they only introduce a device, and it connects when a direct path exists.`}
          control={
            <Switch
              checked={state.relayTraffic}
              disabled={!canWrite || busy}
              aria-label={gt`Send traffic through relays`}
              onCheckedChange={(relayTraffic) => void change({ relayTraffic })}
            />
          }
        />
      ) : null}
      {state.devices.map((device) => (
        <DeviceRow
          key={device.id}
          device={device}
          onRemove={canWrite && !busy ? () => void removeDevice(device) : undefined}
        />
      ))}
      <InvitationDialog
        // The device that used the invitation closes it.
        invitation={
          invited !== null && state.devices.length <= invited.devicesBefore
            ? invited.invitation
            : null
        }
        onClose={() => setInvited(null)}
      />
    </SettingsSection>
  );
}

function DeviceRow({
  device,
  onRemove,
}: {
  readonly device: PrivateConnectionDevice;
  readonly onRemove: (() => void) | undefined;
}) {
  const gt = useGT();
  const { connection } = device;
  const status =
    connection === null
      ? gt`Not connected`
      : connection.path === "direct"
        ? gt`Connected directly · ${{ address: connection.address }}`
        : gt`Connected through ${{ relay: URL.parse(connection.address)?.host ?? connection.address }}`;
  return (
    <div className={ITEM_ROW_CLASSNAME}>
      <div className={ITEM_ROW_INNER_CLASSNAME}>
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex min-h-5 items-center gap-1.5">
            <ConnectionStatusDot
              tooltipText={status}
              dotClassName={connection === null ? "bg-muted-foreground/30" : "bg-success"}
              pingClassName={null}
            />
            <h3 className="text-sm font-medium text-foreground" dir={textDirection(device.name)}>
              {device.name}
            </h3>
          </div>
          <p className="text-xs text-muted-foreground">{status}</p>
        </div>
        <Button
          size="xs"
          variant="destructive-outline"
          disabled={onRemove === undefined}
          onClick={onRemove}
        >
          <T>Remove</T>
        </Button>
      </div>
    </div>
  );
}

function InvitationDialog({
  invitation,
  onClose,
}: {
  readonly invitation: PrivateConnectionInvitation | null;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  return (
    <Dialog open={invitation !== null} onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogPopup className="max-w-sm">
        <DialogHeader>
          <DialogTitle>
            <T>Add device</T>
          </DialogTitle>
          <DialogDescription>
            {invitation === null
              ? null
              : gt`On the other device, open Settings → Environments → Add environment and scan this code or paste its link. It works once, until ${{ time: formatShortTimestamp(DateTime.formatIso(invitation.expiresAt), timestampFormat) }}.`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {invitation === null ? null : (
            <div className="mx-auto w-fit rounded-xl bg-white p-3">
              <QRCodeSvg
                value={invitation.url}
                size={264}
                level="L"
                marginSize={1}
                title={gt`Pixel Brite Link. Scan with the phone app`}
              />
            </div>
          )}
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button
            variant="outline"
            onClick={() => invitation && copyToClipboard(invitation.url, undefined)}
          >
            {isCopied ? gt`Copied` : gt`Copy link`}
          </Button>
          <DialogClose render={<Button />}>
            <T>Done</T>
          </DialogClose>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
