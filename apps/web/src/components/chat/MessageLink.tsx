import { useState } from "react";
import type { ConversationLinkPreview } from "@t3tools/contracts/orchestrationV2";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useAtomValue } from "@effect/atom-react";
import { makeMessageLinkPreviews } from "@t3tools/client-runtime/user-message";
import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../rpc/atomRegistry";

export const messageLinks = makeMessageLinkPreviews(
  appAtomRegistry,
  connectionAtomRuntime,
  async (url) => window.desktopBridge?.messageLinkPreview?.(url) ?? null,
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
    <div className="mx-3 mt-2 flex items-center gap-3 rounded-xl bg-muted/60 p-2">
      {preview.image ? (
        <img src={preview.image} alt="" className="h-12 w-20 rounded-lg object-cover" />
      ) : null}
      <div className="min-w-0">
        <div className="truncate text-sm font-medium">{preview.title || href}</div>
        <div className="truncate text-xs text-muted-foreground">{new URL(href).hostname}</div>
      </div>
    </div>
  );
}

export function MessageLinkCard({
  environmentId,
  href,
  preview,
  image,
  outgoing,
}: {
  environmentId: EnvironmentId;
  href: string;
  preview: ConversationLinkPreview | undefined;
  image: string | undefined;
  outgoing: boolean;
}) {
  const local = useAtomValue(
    messageLinks.cached(environmentId, outgoing && !preview ? href : null),
  );
  const [failed, setFailed] = useState(false);
  const src = image ?? local?.image;
  const card = preview ?? local;
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      data-link-card={card ? "" : undefined}
      className={card ? "block w-80 max-w-full overflow-hidden" : "underline wrap-anywhere"}
    >
      {card ? (
        <>
          {src && !failed ? (
            <img
              className="mb-1.5 aspect-2/1 w-full rounded-lg object-cover"
              alt=""
              src={src}
              onError={() => setFailed(true)}
            />
          ) : null}
          <div className="line-clamp-2 text-sm leading-snug font-medium wrap-anywhere">
            {card.title || href}
          </div>
          <div className="truncate text-2xs leading-tight opacity-60">{new URL(href).hostname}</div>
        </>
      ) : (
        href
      )}
    </a>
  );
}
