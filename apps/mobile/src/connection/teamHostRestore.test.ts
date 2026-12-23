import { describe, expect, it } from "vite-plus/test";

import {
  decodeTeamHostIntents,
  planTeamHostRestore,
  teamHostIntentFor,
  withoutTeamHostIntent,
  withoutTeamHostIntents,
  withTeamHostIntent,
  type TeamHostIntent,
} from "./teamHostRestore";

const session = { registryOrigin: "https://relay.example.com", accountId: "user-1" };
const intent = (overrides: Partial<TeamHostIntent> = {}): TeamHostIntent => ({
  relayOrigin: "https://relay.example.com",
  accountId: "user-1",
  teamId: "team-1",
  enrollmentId: "enrollment-1",
  approvalId: "approval-1",
  ...overrides,
});
const row = (
  overrides: Partial<{
    key: string;
    teamId: string;
    enrollmentId: string;
    approvalId: string | null;
    handle: object | undefined;
    phase: string;
  }> = {},
) => ({
  key: "team-1/enrollment-1",
  teamId: "team-1",
  enrollmentId: "enrollment-1",
  approvalId: "approval-1" as string | null,
  handle: undefined as object | undefined,
  phase: "available",
  ...overrides,
});

describe("teamHostIntentFor", () => {
  it("records the relay, account, team, enrollment and approval a user connected", () => {
    expect(
      teamHostIntentFor(session, {
        teamId: "team-1",
        enrollmentId: "enrollment-1",
        approvalId: "approval-1",
      }),
    ).toEqual(intent());
    expect(teamHostIntentFor(session, { teamId: "team-1", enrollmentId: "enrollment-1" })).toEqual(
      intent({ approvalId: null }),
    );
  });

  it("records nothing without a relay origin", () => {
    expect(
      teamHostIntentFor({ accountId: "user-1" }, { teamId: "team-1", enrollmentId: "e" }),
    ).toBeNull();
  });
});

describe("team host intent list", () => {
  it("keeps one intent per host and lets Disconnect remove it whatever its approval", () => {
    const replaced = withTeamHostIntent([intent()], intent({ approvalId: "approval-2" }));
    expect(replaced).toEqual([intent({ approvalId: "approval-2" })]);
    const other = intent({ enrollmentId: "enrollment-2" });
    expect(withoutTeamHostIntent([...replaced, other], intent())).toEqual([other]);
  });

  it("drops a stale intent without dropping a newer choice for the same host", () => {
    const newer = intent({ approvalId: "approval-2" });
    expect(withoutTeamHostIntents([newer], [intent()])).toEqual([newer]);
    expect(withoutTeamHostIntents([intent(), newer], [intent()])).toEqual([newer]);
  });

  it("does not let one account or relay remove another's intent", () => {
    const list = [intent(), intent({ accountId: "user-2" }), intent({ relayOrigin: "https://b" })];
    expect(withoutTeamHostIntent(list, intent())).toEqual(list.slice(1));
  });

  it("decodes only well-formed persisted intents and only their identity fields", () => {
    expect(
      decodeTeamHostIntents([
        intent(),
        intent({ approvalId: null }),
        { ...intent(), accountId: 1 },
        { ...intent({ teamId: "team-2" }), token: "secret" },
        null,
      ]),
    ).toEqual([intent(), intent({ approvalId: null }), intent({ teamId: "team-2" })]);
    expect(decodeTeamHostIntents("nope")).toBeUndefined();
  });
});

describe("planTeamHostRestore", () => {
  const plan = (
    input: Partial<Parameters<typeof planTeamHostRestore<ReturnType<typeof row>>>[0]>,
  ) =>
    planTeamHostRestore({
      intents: [intent()],
      session,
      status: "ready",
      rows: [row()],
      attempted: new Set(),
      ...input,
    });

  it("reconnects a host the user chose once the directory lists it", () => {
    expect(plan({}).connect.map(({ key }) => key)).toEqual(["team-1/enrollment-1"]);
  });

  it("never connects an untouched grant", () => {
    const untouched = row({ key: "team-1/enrollment-2", enrollmentId: "enrollment-2" });
    expect(plan({ rows: [row(), untouched] }).connect).toEqual([row()]);
    expect(plan({ intents: [], rows: [untouched] }).connect).toEqual([]);
  });

  it("matches only the same account and relay", () => {
    expect(plan({ session: { ...session, accountId: "user-2" } }).connect).toEqual([]);
    expect(plan({ session: { ...session, registryOrigin: "https://other" } }).connect).toEqual([]);
    expect(plan({ session: { accountId: "user-1" } }).connect).toEqual([]);
  });

  it("does not reuse an intent for a different approval and drops it as stale", () => {
    const switched = row({ approvalId: "approval-2" });
    expect(plan({ rows: [switched] })).toEqual({ connect: [], stale: [intent()] });
  });

  it("keeps the intent of a host the directory no longer lists", () => {
    expect(plan({ rows: [] })).toEqual({ connect: [], stale: [] });
  });

  it("acts only on a ready directory", () => {
    for (const status of ["loading", "failed", "unsupported"] as const) {
      expect(plan({ status, rows: [row({ approvalId: "approval-2" })] })).toEqual({
        connect: [],
        stale: [],
      });
    }
  });

  it("leaves open, pending and already attempted hosts alone", () => {
    expect(plan({ rows: [row({ handle: {} })] }).connect).toEqual([]);
    for (const phase of [
      "connecting",
      "denied",
      "unavailable",
      "proof-invalid",
      "relay-internal",
    ]) {
      expect(plan({ rows: [row({ phase })] }).connect).toEqual([]);
    }
    expect(plan({ attempted: new Set(["team-1/enrollment-1"]) }).connect).toEqual([]);
  });
});
