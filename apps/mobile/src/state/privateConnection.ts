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
  answer: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:private-connection:answer",
    tag: WS_METHODS.privateConnectionAnswer,
  }),
};
