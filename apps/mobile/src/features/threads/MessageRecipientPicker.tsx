import { conversationRecipients } from "@t3tools/client-runtime/user-message";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type MessageRecipient } from "@t3tools/contracts/rpc";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { ConversationAvatar } from "../../components/ProjectFavicon";
import { AppText, AppTextInput } from "../../components/ui/AppText";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useDebouncedValue } from "../../state/queries";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";

export function MessageRecipientPicker(props: {
  readonly environmentId: EnvironmentId;
  readonly messenger: boolean;
  readonly selected: MessageRecipient | null;
  readonly onSelect: (recipient: MessageRecipient | null) => void;
  readonly locked: boolean;
  readonly headerInset: number;
  readonly bottomInset: number;
}) {
  const gt = useGT();
  const [text, setText] = useState("");
  const query = text.trim();
  const debounced = useDebouncedValue(query, 200);
  const ready = query.length >= 2 && query === debounced && !props.selected;
  const result = useEnvironmentQuery(
    ready
      ? serverEnvironment.messageRecipients({
          environmentId: props.environmentId,
          input: { query, ...(props.messenger ? { messenger: true as const } : {}) },
        })
      : null,
  );
  const matches = ready ? conversationRecipients(result.data, props.messenger) : [];
  const to = gt({ context: "message recipient field" })`To`;
  return (
    <View
      style={{
        position: "absolute",
        top: props.headerInset,
        left: 0,
        right: 0,
        bottom: props.bottomInset,
      }}
      className="px-4 pt-2"
    >
      <View className="flex-row items-center gap-3 border-b border-border px-2">
        <AppText className="text-base text-foreground-muted">{to}</AppText>
        {props.selected ? (
          <Pressable
            disabled={props.locked}
            accessibilityRole="button"
            accessibilityLabel={gt`Change recipient`}
            onPress={() => {
              setText("");
              props.onSelect(null);
            }}
            className="min-h-14 flex-1 flex-row items-center gap-2 py-2"
          >
            <ConversationAvatar
              environmentId={props.environmentId}
              threadId={props.selected.threadId}
              title={props.selected.name ?? props.selected.address}
              size={24}
            />
            <View className="min-w-0 flex-1">
              <AppText className="text-base font-t3-medium" numberOfLines={1}>
                {props.selected.name ?? props.selected.address}
              </AppText>
              {props.selected.name ? (
                <AppText className="text-sm text-foreground-secondary" numberOfLines={1}>
                  {props.selected.address}
                </AppText>
              ) : null}
            </View>
            <SymbolView
              name="xmark.circle.fill"
              size={19}
              tintColorClassName="accent-icon-muted"
              type="monochrome"
            />
          </Pressable>
        ) : (
          <AppTextInput
            accessibilityLabel={to}
            autoFocus
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType={props.messenger ? "default" : "email-address"}
            maxLength={254}
            editable={!props.locked}
            value={text}
            onChangeText={setText}
            placeholder={props.messenger ? gt`Search` : gt`Name, phone number, or email`}
            className="min-h-14 flex-1 border-0 bg-transparent px-0"
            onSubmitEditing={() => {
              if (matches.length === 1 && matches[0]) props.onSelect(matches[0]);
            }}
          />
        )}
        {ready && result.isPending ? <AppActivityIndicator colorClassName="accent-icon" /> : null}
      </View>
      <ScreenScrollView
        keyboardShouldPersistTaps="handled"
        className="flex-1"
        contentInsetAdjustmentBehavior="never"
        contentContainerClassName="py-2"
      >
        {matches.map((recipient) => (
          <ListActionRow
            key={recipient.address}
            leading={
              <ConversationAvatar
                environmentId={props.environmentId}
                threadId={recipient.threadId}
                title={recipient.name ?? recipient.address}
                size={24}
              />
            }
            label={recipient.name ?? recipient.address}
            {...(recipient.name ? { description: recipient.address } : {})}
            disabled={props.locked}
            onPress={() => props.onSelect(recipient)}
          />
        ))}
        {ready && !result.isPending && !matches.length ? (
          <AppText className="px-2 py-4 text-foreground-muted">
            {result.error ??
              (props.messenger
                ? gt`No results`
                : gt`No matches. Enter a full phone number or email address.`)}
          </AppText>
        ) : null}
      </ScreenScrollView>
    </View>
  );
}
