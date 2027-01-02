import { useAtomValue } from "@effect/atom-react";
import { makeMessageLinkPreviews } from "@t3tools/client-runtime/user-message";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { MessageLinkPreview } from "@t3tools/contracts/ipc";
import { requireOptionalNativeModule } from "expo";
import { Image } from "expo-image";
import { View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../state/atom-registry";

const native = requireOptionalNativeModule<{
  messageLinkPreview?: (url: string) => Promise<MessageLinkPreview | null>;
}>("T3NativeControls");

export const messageLinks = makeMessageLinkPreviews(
  appAtomRegistry,
  connectionAtomRuntime,
  async (url) => native?.messageLinkPreview?.(url) ?? null,
);

export function MessageLinkDraft({
  environmentId,
  href,
}: {
  environmentId: EnvironmentId;
  href: string;
}) {
  const preview = useAtomValue(messageLinks.draft(environmentId, href));
  if (!preview) return null;
  return (
    <View className="mx-3 flex-row items-center gap-3 rounded-2xl bg-subtle-strong p-2">
      {preview.image ? (
        <Image
          source={preview.image}
          style={{ width: 80, height: 48, borderRadius: 8 }}
          contentFit="cover"
        />
      ) : null}
      <View className="min-w-0 flex-1">
        <Text numberOfLines={1} className="font-t3-medium text-sm text-foreground">
          {preview.title || href}
        </Text>
        <Text numberOfLines={1} className="text-xs text-foreground-muted">
          {new URL(href).hostname}
        </Text>
      </View>
    </View>
  );
}
