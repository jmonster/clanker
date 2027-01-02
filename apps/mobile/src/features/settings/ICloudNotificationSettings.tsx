import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  settleAsyncResult,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useAtomValue } from "@effect/atom-react";
import { useGT, useMessages } from "gt-react-native";
import { Linking } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import * as Dialog from "../../components/ui/Dialog";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { runtime } from "../../lib/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import { saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  alertsReadyAtom,
  cardsEnabledAtom,
  onlyWhenNeededAtom,
  refreshAlerts,
} from "../agent-awareness/iCloudAlerts";
import { requestAgentNotificationPermission } from "../agent-awareness/notificationPermissions";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";

/** The user's Macs alert this phone themselves, so nothing here needs an account. */
export function ICloudNotificationSettings() {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const ready = useAtomValue(alertsReadyAtom);
  const onlyWhenNeeded = useAtomValue(onlyWhenNeededAtom);
  const cardsEnabled = useAtomValue(cardsEnabledAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);

  const toSettings = [
    { text: gt`Cancel`, style: "cancel" as const },
    { text: gt`Open Settings`, onPress: () => void Linking.openSettings() },
  ];

  const enable = async () => {
    const result = await settleAsyncResult(() =>
      runtime.runPromiseExit(requestAgentNotificationPermission),
    );
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      const error = squashAtomCommandFailure(result);
      Dialog.alert(
        gt`Notifications unavailable`,
        error instanceof Error
          ? (errorDisplayMessage(error, m) ?? error.message)
          : gt`Could not request notification permission.`,
      );
      return;
    }
    if (result.value.type !== "granted") {
      Dialog.alert(
        gt`Notifications disabled`,
        gt`Notifications were denied for this app. Open Settings to enable them.`,
        toSettings,
      );
      return;
    }
    await refreshAlerts();
    if (appAtomRegistry.get(alertsReadyAtom)) return;
    Dialog.alert(
      gt`Couldn't finish enabling notifications`,
      gt`Notification access was granted, but this device could not be registered with ${{ product: "iCloud" }}. Notifications will start once registration succeeds.`,
    );
  };

  const disable = () =>
    Dialog.alert(
      gt`Disable notifications`,
      gt`Open system Settings to disable notifications for ${{ product: "T3 Code" }}.`,
      toSettings,
    );

  return (
    <SettingsScreen title={gt`Notifications`}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <SettingsSection title={gt`Agent activity`}>
          <SettingsSwitchRow
            icon="bell.badge"
            label={gt`Device Notifications`}
            disabled={ready === null}
            value={ready === true}
            onValueChange={(on) => (on ? void enable() : disable())}
          />
          <SettingsSwitchRow
            icon="person.badge.clock"
            label={gt`Only when a thread needs you`}
            subtitle={gt`Approvals, questions and failures. Finished turns stay quiet.`}
            disabled={onlyWhenNeeded === null}
            value={onlyWhenNeeded === true}
            onValueChange={(notificationsOnlyWhenNeeded) =>
              void savePreferences({ notificationsOnlyWhenNeeded })
            }
          />
          <SettingsSwitchRow
            icon="bolt.circle"
            label={gt`Live Activity Updates`}
            disabled={cardsEnabled === null}
            value={cardsEnabled === true}
            onValueChange={(liveActivitiesEnabled) =>
              void savePreferences({ liveActivitiesEnabled })
            }
          />
        </SettingsSection>
      </ScrollView>
    </SettingsScreen>
  );
}
