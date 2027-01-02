/** The loopback ports of this device that reach a server on another machine. */
export const privatePorts = new Set<number>();

/** Whether an address that names this device leads to another machine, by a private connection. */
export function isPrivateAddress(address: string | null): boolean {
  const url = URL.parse(address ?? "");
  return url?.hostname === "127.0.0.1" && privatePorts.has(Number(url.port));
}
