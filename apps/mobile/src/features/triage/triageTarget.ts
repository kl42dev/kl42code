/**
 * The machine triage runs on: the one on screen, else the first connected
 * machine whose server supports triage, among those the thread list covers. The palette row names
 * the pick.
 */
export function pickTriageEnvironment<Id extends string>(input: {
  readonly onScreen: Id | null;
  readonly connected: ReadonlyArray<Id>;
  readonly inScope: (environmentId: Id) => boolean;
  readonly supportsTriage: (environmentId: Id) => boolean;
}): Id | null {
  if (input.onScreen !== null && input.inScope(input.onScreen)) return input.onScreen;
  return input.connected.find((id) => input.inScope(id) && input.supportsTriage(id)) ?? null;
}
