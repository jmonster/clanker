import type { LiveActivityFactory } from "expo-widgets";

import type { AgentActivityProps } from "../../widgets/AgentActivity";

export function machineCard(
  _environmentId: string,
): LiveActivityFactory<AgentActivityProps> | null {
  return null;
}
