import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { privateConnection } from "~/state/privateConnection";
import { useEnvironmentQuery } from "~/state/query";

/**
 * Whether the environment's activity reaches phones through T3 Connect. A server that pairs over
 * iCloud alerts them itself. False until the server answers.
 */
export function useRelaysAgentActivity(environmentId: EnvironmentId | null): boolean {
  const { data, error } = useEnvironmentQuery(
    environmentId === null ? null : privateConnection.state({ environmentId, input: {} }),
  );
  return data === null ? error !== null : data.iCloudPairing !== true;
}
