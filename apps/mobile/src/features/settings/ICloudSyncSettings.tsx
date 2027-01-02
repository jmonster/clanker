import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { usesICloud } from "../../lib/sharedKeychain";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";

/** Lets this phone's settings differ from those on the user's other devices. */
export function ICloudSyncSettings() {
  const gt = useGT();
  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  if (!usesICloud()) return null;
  const ready = AsyncResult.isSuccess(preferences) && !preferences.waiting;
  return (
    <View className="gap-3">
      <SettingsSection title={gt`iCloud`}>
        <SettingsSwitchRow
          icon="arrow.triangle.2.circlepath"
          label={gt`Sync settings with iCloud`}
          disabled={!ready}
          value={!AsyncResult.isSuccess(preferences) || preferences.value.iCloudSync !== false}
          onValueChange={(iCloudSync) => {
            void savePreferences({ iCloudSync });
          }}
        />
      </SettingsSection>
      <Text className="px-2 text-sm text-foreground-muted">
        {gt`Keep the settings on this device the same as on your other Macs, iPhones and iPads. Turn this off to let this device have its own. When you turn it on again, the settings of your other devices replace them.`}
      </Text>
    </View>
  );
}
