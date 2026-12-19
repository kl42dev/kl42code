import * as Schema from "effect/Schema";

/** A team host the user connected and has not disconnected; never carries credentials. */
const TeamHostIntent = Schema.Struct({
  relayOrigin: Schema.String,
  accountId: Schema.String,
  teamId: Schema.String,
  enrollmentId: Schema.String,
  approvalId: Schema.NullOr(Schema.String),
});
export type TeamHostIntent = typeof TeamHostIntent.Type;
const isTeamHostIntent = Schema.is(TeamHostIntent);

export function decodeTeamHostIntents(value: unknown): ReadonlyArray<TeamHostIntent> | undefined {
  if (!Array.isArray(value)) return undefined;
  return value
    .filter(isTeamHostIntent)
    .map(({ relayOrigin, accountId, teamId, enrollmentId, approvalId }) => ({
      relayOrigin,
      accountId,
      teamId,
      enrollmentId,
      approvalId,
    }));
}

interface IntentSession {
  readonly registryOrigin?: string | undefined;
  readonly accountId: string;
}
interface IntentHost {
  readonly teamId: string;
  readonly enrollmentId: string;
  readonly approvalId?: string | null | undefined;
}

export function teamHostIntentFor(session: IntentSession, host: IntentHost): TeamHostIntent | null {
  if (!session.registryOrigin) return null;
  return {
    relayOrigin: session.registryOrigin,
    accountId: session.accountId,
    teamId: host.teamId,
    enrollmentId: host.enrollmentId,
    approvalId: host.approvalId ?? null,
  };
}

const sameHost = (a: TeamHostIntent, b: TeamHostIntent) =>
  a.relayOrigin === b.relayOrigin &&
  a.accountId === b.accountId &&
  a.teamId === b.teamId &&
  a.enrollmentId === b.enrollmentId;

export const withoutTeamHostIntent = (
  intents: ReadonlyArray<TeamHostIntent>,
  intent: TeamHostIntent,
): ReadonlyArray<TeamHostIntent> => intents.filter((candidate) => !sameHost(candidate, intent));

/** Removes exactly these intents, so a newer choice for the same host survives. */
export const withoutTeamHostIntents = (
  intents: ReadonlyArray<TeamHostIntent>,
  removed: ReadonlyArray<TeamHostIntent>,
): ReadonlyArray<TeamHostIntent> =>
  intents.filter(
    (candidate) =>
      !removed.some(
        (intent) => sameHost(candidate, intent) && candidate.approvalId === intent.approvalId,
      ),
  );

export const withTeamHostIntent = (
  intents: ReadonlyArray<TeamHostIntent>,
  intent: TeamHostIntent,
): ReadonlyArray<TeamHostIntent> => [...withoutTeamHostIntent(intents, intent), intent];

/**
 * Picks the listed hosts to reconnect: each must match an intent of this relay account exactly,
 * including its approval, and have no handle or connect in flight. An intent whose host is now
 * listed under another approval is stale; one whose host is not listed is kept.
 */
export function planTeamHostRestore<
  Row extends IntentHost & {
    readonly key: string;
    readonly handle?: unknown;
    readonly phase: string;
  },
>(input: {
  readonly intents: ReadonlyArray<TeamHostIntent>;
  readonly session: IntentSession;
  readonly status: "loading" | "failed" | "unsupported" | "ready";
  readonly rows: ReadonlyArray<Row>;
  readonly attempted: ReadonlySet<string>;
}): { readonly connect: ReadonlyArray<Row>; readonly stale: ReadonlyArray<TeamHostIntent> } {
  const connect: Row[] = [];
  const stale: TeamHostIntent[] = [];
  if (input.status !== "ready") return { connect, stale };
  for (const row of input.rows) {
    const listed = teamHostIntentFor(input.session, row);
    if (listed === null) continue;
    const chosen = input.intents.find((intent) => sameHost(intent, listed));
    if (chosen === undefined) continue;
    if (chosen.approvalId !== listed.approvalId) {
      stale.push(chosen);
      continue;
    }
    if (row.handle === undefined && row.phase !== "connecting" && !input.attempted.has(row.key)) {
      connect.push(row);
    }
  }
  return { connect, stale };
}
