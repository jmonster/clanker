import { useAtomValue } from "@effect/atom-react";
import { type StaticScreenProps, useNavigation } from "@react-navigation/native";
import {
  describeModelSetting,
  modelSettingCatalog,
  modelSettingChoices,
  modelSettingInherits,
  type ModelSettingKey,
  offersPickedModel,
  skipTargetsWithoutModel,
  textGenerationConfig,
  unsetModelSetting,
} from "@t3tools/client-runtime/settings-models";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { useGT, useMessages } from "gt-react-native";
import * as Equal from "effect/Equal";
import { useRef, useState } from "react";

import type { AppSymbolName } from "../../components/ui/AppSymbol";
import * as Dialog from "../../components/ui/Dialog";
import { ListRow } from "../../components/ui/ListRow";
import { buildModelOptions, groupByProvider, serverConfigForCwd } from "../../lib/modelOptions";
import { environmentServerConfigsAtom } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { ThreadSettingsPickerScreen } from "../threads/ThreadSettingsSheet";
import {
  planMobileScopedSettingsClear,
  planServerSettingsWrites,
  type ScopedMobileSettingsTarget,
} from "./settings-scoped-server";
import { useScopedSettingsTargets } from "./useScopedSettingsTargets";
import { useSettingsWriter } from "./useSettingsWriter";

function useModelSettingTargets(targets: readonly ScopedMobileSettingsTarget[]) {
  const configs = useAtomValue(environmentServerConfigsAtom);
  return targets.map(({ environment, projectId, settings, workspaceRoot }) => {
    const config = serverConfigForCwd(
      configs.get(environment.environmentId),
      workspaceRoot ?? null,
    );
    return {
      environmentId: environment.environmentId,
      label: environment.label,
      projectId,
      settings,
      providers: config?.providers ?? null,
      config,
    };
  });
}

/** The model saved on every target, opening the picker. */
export function ModelSettingRow(props: {
  readonly icon: AppSymbolName;
  readonly setting: ModelSettingKey;
  readonly label: string;
  readonly targets: readonly ScopedMobileSettingsTarget[];
  readonly disabled: boolean;
}) {
  const m = useMessages();
  const navigation = useNavigation();
  const { value, note } = describeModelSetting(
    useModelSettingTargets(props.targets),
    props.setting,
    m,
  );
  return (
    <ListRow
      icon={props.icon}
      label={props.label}
      detail={value}
      {...(note === null ? {} : { description: note, oneLine: true })}
      disabled={props.disabled}
      onPress={() => navigation.navigate("SettingsModel", { setting: props.setting })}
    />
  );
}

/** Picks one model setting for everything the Settings filter selects. */
export function SettingsModelRouteScreen({
  route,
}: StaticScreenProps<{ readonly setting: ModelSettingKey }>) {
  const { setting } = route.params;
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { targets, projectSelected, canWriteSettings } = useScopedSettingsTargets();
  const modelTargets = useModelSettingTargets(targets);
  const saved = describeModelSetting(modelTargets, setting, m);
  const textGeneration = setting === "textGenerationModelSelection";
  const shown = targets[0];
  const shownModels = modelTargets[0];
  const catalog =
    setting === "defaultModelSelection"
      ? modelSettingCatalog(modelTargets, ({ config, projectId }) =>
          buildModelOptions(config, null, undefined, projectId),
        )
      : null;
  // Shown ahead of the server, so a second option changed right away builds on the first.
  const [picked, setPicked] = useState<{
    readonly selection: ModelSelection | null;
    readonly keeps: ReturnType<typeof skipTargetsWithoutModel>["keeps"];
    readonly saved: boolean;
  } | null>(null);
  // Once the server reports the pick back, later changes from elsewhere show again.
  if (
    picked?.saved === true &&
    modelTargets.every(
      (target) =>
        picked.keeps(target) ||
        (Equal.equals(target.settings[setting], picked.selection ?? unsetModelSetting(setting)) &&
          !modelSettingInherits(target, setting)),
    )
  ) {
    setPicked(null);
  }
  const selection = picked === null ? (saved.inherited ? null : saved.selection) : picked.selection;
  const saving = useRef<Promise<unknown>>(Promise.resolve());
  const writeSettings = useSettingsWriter();
  const save = (next: ModelSelection | null) => {
    if (targets.length === 0) {
      Dialog.alert(gt`The environment is not connected. Reconnect it and try again.`);
      return;
    }
    if (!canWriteSettings) return;
    const { keeps, note } = skipTargetsWithoutModel(
      modelTargets,
      next === null || shownModels === undefined
        ? () => true
        : catalog
          ? (target) => catalog.offers(next, target)
          : offersPickedModel({ shown: shownModels, selection: next, textGeneration }),
      m,
    );
    const pick = { selection: next, keeps, saved: false };
    setPicked(pick);
    if (note !== null) Dialog.alert(note);
    const plan = (current: typeof targets) =>
      planServerSettingsWrites(
        current.filter(
          ({ environment, projectId }) =>
            !keeps({ environmentId: environment.environmentId, projectId }),
        ),
        projectSelected,
        { [setting]: next ?? unsetModelSetting(setting) },
      );
    saving.current = saving.current.then(async () => {
      const landed = await writeSettings(targets, plan);
      // A later pick is still to be saved, and stays shown.
      setPicked((current) =>
        current !== pick ? current : landed ? { ...pick, saved: true } : null,
      );
    });
  };

  const inherit = () => {
    if (!canWriteSettings) return;
    saving.current = saving.current.then(() =>
      writeSettings(targets, (current) =>
        planMobileScopedSettingsClear(current, ["defaultModelSelection"]),
      ),
    );
  };
  const environmentConfig = shownModels?.config;
  const refreshable = useEnvironmentsWithScope(
    targets.map((target) => target.environment),
    AuthOrchestrationReadScope,
  );
  const config =
    textGeneration && environmentConfig
      ? textGenerationConfig(environmentConfig)
      : environmentConfig;
  const projectId = shown?.projectId ?? null;
  return (
    <ThreadSettingsPickerScreen
      environmentId={
        catalog && targets.length > 1 ? null : (shown?.environment.environmentId ?? null)
      }
      {...(catalog ? { refreshEnvironments: [...refreshable] } : {})}
      projectId={projectId}
      cwd={catalog && targets.length === 1 ? (shown?.workspaceRoot ?? null) : null}
      textGeneration={textGeneration}
      providerGroups={groupByProvider(
        catalog?.options ?? buildModelOptions(config, selection, undefined, projectId),
      )}
      selectedModel={selection}
      prompt=""
      onPromptChange={() => {}}
      modelChoices={modelSettingChoices(
        {
          setting,
          inherited: picked === null && saved.inherited,
          unset: picked === null ? saved.unset : picked.selection === null,
          canInherit: projectSelected && setting === "defaultModelSelection",
        },
        m,
      )}
      onSelectModelChoice={(id) => (id === "inherit" ? inherit() : save(null))}
      onSelectModel={(option) => save(option.selection)}
      onUpdateOptionSelections={(options) => {
        if (selection) save({ ...selection, options });
      }}
      onClose={() => navigation.goBack()}
    />
  );
}
