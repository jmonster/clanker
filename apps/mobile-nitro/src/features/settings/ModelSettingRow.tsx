import { useAtomValue } from "@effect/atom-react";
import { serverConfigForCwd } from "@t3tools/client-runtime/providerSkills";
import {
  describeModelSetting,
  modelSettingCatalog,
  modelSettingChoices,
  type ModelSettingKey,
  offersPickedModel,
  skipTargetsWithoutModel,
  unsetModelSetting,
} from "@t3tools/client-runtime/settings-models";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import * as Atom from "effect/reactivity/Atom";
import { useLayoutEffect, useRef } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { alert } from "../../ui/uikit.ts";
import { openModelPickerForDraft } from "../modelPicker/ModelPicker.tsx";
import { buildModelOptions } from "../modelPicker/modelOptions.ts";
import { ValueRow } from "./controls.tsx";
import type { ScopedMobileSettingsTarget } from "./scopedServerSettings.ts";

/** Picks out the targets that a save leaves as they are. */
export type KeepsSetting = (target: ScopedMobileSettingsTarget) => boolean;

// An alert opened over the model sheet would leave with it.
const SHEET_CLOSE_MS = 600;

const providersAtom = Atom.family((environmentIds: string) =>
  Atom.make((get) =>
    (JSON.parse(environmentIds) as ReadonlyArray<EnvironmentId>).map((environmentId) =>
      get(serverEnvironment.providersValueAtom(environmentId)),
    ),
  ).pipe(Atom.withLabel(`nitro:settings-providers:${environmentIds}`)),
);

/** The model saved on every target, opening the picker. */
export function ModelSettingRow(props: {
  readonly icon: string;
  readonly setting: ModelSettingKey;
  readonly label: string;
  readonly targets: ReadonlyArray<ScopedMobileSettingsTarget>;
  readonly disabled: boolean;
  readonly onChange: (patch: ServerSettingsPatch, keeps?: KeepsSetting) => void;
  readonly onInherit?: () => void;
}) {
  const m = useMessages();
  const { setting, targets } = props;
  const providers = useAtomValue(
    providersAtom(JSON.stringify(targets.map(({ environment }) => environment.environmentId))),
  );
  const modelTargets = targets.map(
    ({ environment, projectId, settings, workspaceRoot }, index) => ({
      environmentId: environment.environmentId,
      label: environment.label,
      projectId,
      settings,
      workspaceRoot,
      providers: providers[index] ?? null,
    }),
  );
  const { selection, inherited, unset, value, note } = describeModelSetting(
    modelTargets,
    setting,
    m,
  );
  // The picker stays open over later renders. Its picks are checked for and saved to the
  // environments selected by then.
  const latest = useRef({ modelTargets, onChange: props.onChange, onInherit: props.onInherit });
  useLayoutEffect(() => {
    latest.current = { modelTargets, onChange: props.onChange, onInherit: props.onInherit };
  });
  const shown = targets[0];
  const shownModels = modelTargets[0];
  const textGeneration = setting === "textGenerationModelSelection";
  return (
    <ValueRow
      icon={props.icon}
      label={props.label}
      value={value}
      {...(note === null ? {} : { line: note })}
      chevron="right"
      disabled={props.disabled}
      onPress={() => {
        if (shown === undefined || shownModels === undefined) return;
        const catalog =
          setting === "defaultModelSelection"
            ? Atom.make((get) =>
                modelSettingCatalog(
                  modelTargets.map((target) => {
                    const config = serverConfigForCwd(
                      get(serverEnvironment.configValueAtom(target.environmentId)),
                      target.workspaceRoot ?? null,
                    );
                    return { ...target, providers: config?.providers ?? null, config };
                  }),
                  ({ config, projectId }) => buildModelOptions(config, null, projectId),
                ),
              )
            : undefined;
        openModelPickerForDraft({
          environmentId: shown.environment.environmentId,
          projectId: shown.projectId,
          selection: inherited ? null : selection,
          textGeneration,
          ...(catalog ? { catalog } : {}),
          ...(catalog && targets.length > 1 ? { hideFavorites: true } : {}),
          modelChoices: modelSettingChoices(
            {
              setting,
              inherited,
              unset,
              canInherit: props.onInherit !== undefined,
            },
            m,
          ),
          onSelectModelChoice: (id) => {
            if (id === "inherit") latest.current.onInherit?.();
            else latest.current.onChange({ [setting]: unsetModelSetting(setting) });
          },
          onSelectModel: (next) => {
            const current = latest.current;
            const scoped = catalog ? appAtomRegistry.get(catalog) : null;
            const { keeps, note } = skipTargetsWithoutModel(
              current.modelTargets,
              scoped
                ? (target) => scoped.offers(next, target)
                : offersPickedModel({ shown: shownModels, selection: next, textGeneration }),
              m,
            );
            current.onChange({ [setting]: next }, ({ environment, projectId }) =>
              keeps({ environmentId: environment.environmentId, projectId }),
            );
            if (note !== null) setTimeout(() => alert(note, ""), SHEET_CLOSE_MS);
          },
        });
      }}
    />
  );
}
