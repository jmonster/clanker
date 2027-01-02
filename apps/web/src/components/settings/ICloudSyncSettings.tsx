import { useGT, useMessages } from "gt-react";

import { privateConnection } from "~/state/privateConnection";
import { useEnvironmentQuery } from "~/state/query";
import { ScopedSwitch } from "./ScopedSwitch";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

/** Lets a Mac's settings differ from those on the user's other devices. */
export function ICloudSyncSettings() {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const { environment } = useSettingsScope();
  const { iCloudSync } = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const { data: state } = useEnvironmentQuery(
    environment && privateConnection.state({ environmentId: environment.environmentId, input: {} }),
    m,
  );
  if (!state?.iCloudPairing) return null;
  return (
    <SettingsSection id="icloud" title={gt`iCloud`}>
      <SettingsRow
        serverScoped
        settingKeys={["iCloudSync"]}
        {...setting("icloud-sync")}
        description={gt`Keep the settings on this device the same as on your other Macs, iPhones and iPads. Turn this off to let this device have its own. When you turn it on again, the settings of your other devices replace them.`}
        control={
          <ScopedSwitch
            settingKeys={["iCloudSync"]}
            checked={iCloudSync}
            onCheckedChange={(checked) => updateSettings({ iCloudSync: Boolean(checked) })}
            aria-label={gt`Sync settings with iCloud`}
          />
        }
      />
    </SettingsSection>
  );
}
