import { agentActivityNamed } from "../../widgets/AgentActivity";

const machineCards = new Map<string, ReturnType<typeof agentActivityNamed>>();

/** One Mac's card. The Mac's updates carry the same name, so none touches another's card. */
export function machineCard(environmentId: string) {
  const known = machineCards.get(environmentId);
  if (known !== undefined) return known;
  const card = agentActivityNamed(`AgentActivity/${environmentId}`);
  machineCards.set(environmentId, card);
  return card;
}
