import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopPrivateConnection from "../../privateConnection/DesktopPrivateConnection.ts";
import * as IpcChannels from "../channels.ts";
import { makeIpcMethod, makeSyncIpcMethod } from "../DesktopIpc.ts";

export const getPrivateConnectionPorts = makeSyncIpcMethod({
  channel: IpcChannels.GET_PRIVATE_CONNECTION_PORTS_CHANNEL,
  result: Schema.Array(Schema.Number),
  handler: Effect.fn("desktop.ipc.privateConnection.ports")(function* () {
    return yield* (yield* DesktopPrivateConnection.DesktopPrivateConnection).ports;
  }),
});

export const joinPrivateConnection = makeIpcMethod({
  channel: IpcChannels.JOIN_PRIVATE_CONNECTION_CHANNEL,
  payload: Schema.String,
  result: Schema.Struct({ port: Schema.Number, welcome: Schema.String }),
  handler: Effect.fn("desktop.ipc.privateConnection.join")(function* (invitation) {
    const connection = yield* DesktopPrivateConnection.DesktopPrivateConnection;
    return yield* connection.join(invitation);
  }),
});

export const removePrivateConnection = makeIpcMethod({
  channel: IpcChannels.REMOVE_PRIVATE_CONNECTION_CHANNEL,
  payload: Schema.Number,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.privateConnection.remove")(function* (port) {
    const connection = yield* DesktopPrivateConnection.DesktopPrivateConnection;
    yield* connection.remove(port);
  }),
});

export const updatePrivateConnection = makeIpcMethod({
  channel: IpcChannels.UPDATE_PRIVATE_CONNECTION_CHANNEL,
  payload: Schema.String,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.privateConnection.update")(function* (invitation) {
    const connection = yield* DesktopPrivateConnection.DesktopPrivateConnection;
    yield* connection.update(invitation);
  }),
});
