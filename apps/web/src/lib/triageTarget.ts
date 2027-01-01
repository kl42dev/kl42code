/**
 * The machine triage runs on: the one on screen, else the primary if it
 * supports triage, else the first connected machine that does, among those the
 * sidebar covers. Without No project threads the action still shows and
 * explains the terminal fallback, so this does not check for them.
 */
export function pickTriageEnvironment<Id extends string>(input: {
  readonly onScreen: Id | null;
  readonly primary: Id | null;
  readonly connected: ReadonlyArray<Id>;
  readonly inScope: (environmentId: Id) => boolean;
  readonly supportsTriage: (environmentId: Id) => boolean;
}): Id | null {
  if (input.onScreen !== null && input.inScope(input.onScreen)) return input.onScreen;
  const offers = (id: Id) => input.inScope(id) && input.supportsTriage(id);
  if (input.primary !== null && offers(input.primary)) return input.primary;
  return input.connected.find(offers) ?? null;
}
