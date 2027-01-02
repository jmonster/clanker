import * as Schema from "effect/Schema";

/** The links that `PrivateConnectionInvitation` holds, for the app that reads them. */
export const PRIVATE_CONNECTION_PROTOCOL = "pixelbrite-link:";

/** The public relays that the makers of Iroh run, as its own programs use them. */
export const DEFAULT_PRIVATE_CONNECTION_RELAYS: ReadonlyArray<string> = [
  "https://use1-1.relay.n0.iroh.link/",
  "https://usw1-1.relay.n0.iroh.link/",
  "https://euc1-1.relay.n0.iroh.link/",
  "https://aps1-1.relay.n0.iroh.link/",
];

export const PrivateConnectionSettings = Schema.Struct({
  enabled: Schema.Boolean,
  /** Iroh relays, by URL. They introduce devices to this server from other networks. */
  relays: Schema.Array(Schema.String),
  /** Whether the relays carry traffic, which they can't read, while there is no direct path. */
  relayTraffic: Schema.Boolean,
});
export type PrivateConnectionSettings = typeof PrivateConnectionSettings.Type;

export const PrivateConnectionPath = Schema.Literals(["direct", "relay"]);

export const PrivateConnectionDevice = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  /** How the device's traffic travels now, and to where. Null while it isn't connected. */
  connection: Schema.NullOr(Schema.Struct({ path: PrivateConnectionPath, address: Schema.String })),
});
export type PrivateConnectionDevice = typeof PrivateConnectionDevice.Type;

export const PrivateConnectionState = Schema.Struct({
  ...PrivateConnectionSettings.fields,
  devices: Schema.Array(PrivateConnectionDevice),
  /** Why an enabled connection doesn't run. */
  problem: Schema.NullOr(Schema.Literals(["not_installed", "stopped"])),
});
export type PrivateConnectionState = typeof PrivateConnectionState.Type;

/** A link that lets one device in, once. Whoever has it can use it. */
export const PrivateConnectionInvitation = Schema.Struct({
  url: Schema.String,
  expiresAt: Schema.DateTimeUtc,
});
export type PrivateConnectionInvitation = typeof PrivateConnectionInvitation.Type;

export const PrivateConnectionRemoveInput = Schema.Struct({ deviceId: Schema.String });

const MESSAGES = {
  invalid_relay: "Enter up to 16 relays, each with an https address.",
  not_running: "Pixel Brite Link isn't running.",
  policy: "Your organization doesn't allow other devices to connect.",
  storage: "The change to Pixel Brite Link could not be saved. The server log has details.",
} as const;

export class PrivateConnectionError extends Schema.TaggedError<PrivateConnectionError>()(
  "PrivateConnectionError",
  {
    reason: Schema.Literals(["invalid_relay", "not_running", "policy", "storage"]),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return MESSAGES[this.reason];
  }
}
