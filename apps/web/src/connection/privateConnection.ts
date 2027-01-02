import { PrivateConnection } from "@t3tools/client-runtime/connection";

export const privateConnection = PrivateConnection.make(
  (typeof window === "undefined" ? undefined : window.desktopBridge?.privateConnection) ?? null,
);
