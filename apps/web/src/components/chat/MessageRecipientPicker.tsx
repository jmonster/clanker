import { conversationRecipients } from "@t3tools/client-runtime/user-message";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { MessageRecipient } from "@t3tools/contracts/rpc";
import { useGT } from "gt-react";
import { useState } from "react";

import { useEnvironmentQuery } from "~/state/query";
import { useDebouncedValue } from "~/state/queries";
import { serverEnvironment } from "~/state/server";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
} from "../ui/combobox";

const label = (recipient: MessageRecipient) =>
  recipient.name ? `${recipient.name} · ${recipient.address}` : recipient.address;

export function MessageRecipientPicker(props: {
  environmentId: EnvironmentId;
  messenger: boolean;
  value: MessageRecipient | null;
  onChange: (recipient: MessageRecipient | null) => void;
}) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const term = useDebouncedValue(query.trim(), 200);
  const ready = !props.value && term.length >= 2 && term === query.trim();
  const result = useEnvironmentQuery(
    ready
      ? serverEnvironment.messageRecipients({
          environmentId: props.environmentId,
          input: { query: term, ...(props.messenger ? { messenger: true as const } : {}) },
        })
      : null,
  );
  return (
    <Combobox<MessageRecipient>
      items={ready ? conversationRecipients(result.data, props.messenger) : []}
      filter={null}
      autoHighlight
      itemToStringLabel={label}
      itemToStringValue={(recipient) => recipient.address}
      value={props.value}
      onValueChange={props.onChange}
      onInputValueChange={(next) => {
        setQuery(next);
        if (props.value && next !== label(props.value)) props.onChange(null);
      }}
    >
      <ComboboxInput
        autoFocus
        showClear
        showTrigger={false}
        aria-label={props.messenger ? gt`Search` : gt`Name, phone number, or email`}
        placeholder={props.messenger ? gt`Search` : gt`Name, phone number, or email`}
        maxLength={254}
      />
      <ComboboxPopup>
        {ready && !result.isPending ? (
          <ComboboxEmpty>{result.error ?? gt`No results`}</ComboboxEmpty>
        ) : null}
        <ComboboxList>
          {(item: MessageRecipient) => (
            <ComboboxItem key={item.address} value={item}>
              {label(item)}
            </ComboboxItem>
          )}
        </ComboboxList>
      </ComboboxPopup>
    </Combobox>
  );
}
