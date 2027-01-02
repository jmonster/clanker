import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import { WS_METHODS } from "@t3tools/contracts/rpc";

import { connectionAtomRuntime } from "../connection/runtime";

export const privateConnection = {
  state: createEnvironmentRpcSubscriptionAtomFamily(connectionAtomRuntime, {
    label: "environment-data:private-connection:state",
    tag: WS_METHODS.privateConnectionSubscribe,
  }),
  configure: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:private-connection:configure",
    tag: WS_METHODS.privateConnectionConfigure,
  }),
  /** Its answer is a credential: never cached. */
  invite: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:private-connection:invite",
    tag: WS_METHODS.privateConnectionInvite,
  }),
  remove: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:private-connection:remove",
    tag: WS_METHODS.privateConnectionRemove,
  }),
  answer: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:private-connection:answer",
    tag: WS_METHODS.privateConnectionAnswer,
  }),
};
