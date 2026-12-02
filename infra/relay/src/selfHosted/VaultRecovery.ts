import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";

import * as RelayDb from "../db.ts";
import * as TeamHostAccess from "../team-hosts/TeamHostAccess.ts";
import { lockInstallation } from "./AdminGuard.ts";
import * as Database from "./Database.ts";
import * as LocalAuth from "./LocalAuth.ts";
import * as VaultAudit from "./VaultAudit.ts";
import * as VaultState from "./VaultState.ts";
import { isVaultKeyId } from "./vaultKeyFiles.ts";

const Identifier = Schema.String.check(Schema.makeFilter(isVaultKeyId));
const Role = Schema.Literals(["admin", "member"]);
const PlanAccount = Schema.Struct({ userId: Identifier, role: Role });
const PlanItem = Schema.Struct({
  spaceId: Identifier,
  itemId: Identifier,
  version: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2_147_483_647 })),
});
const VaultReconcilePlan = Schema.Struct({
  version: Schema.Literal(1),
  restoreIncarnation: Identifier,
  accounts: Schema.Array(PlanAccount),
  closedAccounts: Schema.Array(Identifier),
  teams: Schema.Array(
    Schema.Struct({
      teamId: Identifier,
      archived: Schema.Boolean,
      members: Schema.Array(PlanAccount),
    }),
  ),
  retainItems: Schema.Array(PlanItem),
});
export type VaultReconcilePlanV1 = typeof VaultReconcilePlan.Type;
type Account = typeof PlanAccount.Type;

export interface ReconcileObservation {
  readonly restoreIncarnation: string;
  readonly accounts: ReadonlyArray<
    Account & {
      readonly state: "active" | "pending" | "closed";
      readonly enabled: boolean;
      readonly recoveredIncarnation: string | null;
      readonly admittedIncarnation: string | null;
    }
  >;
  readonly teams: VaultReconcilePlanV1["teams"];
  readonly items: VaultReconcilePlanV1["retainItems"];
}

interface TeamChange {
  readonly teamId: string;
  readonly archived: boolean | null;
  readonly putMembers: ReadonlyArray<Account>;
  readonly removeMembers: ReadonlyArray<string>;
}

function hasDuplicates<A>(entries: ReadonlyArray<A>, key: (entry: A) => string) {
  return new Set(entries.map(key)).size !== entries.length;
}

export function validateReconcilePlan(plan: VaultReconcilePlanV1, observed: ReconcileObservation) {
  if (plan.restoreIncarnation !== observed.restoreIncarnation) {
    return { ok: false, reason: "wrong_incarnation" } as const;
  }
  if (
    hasDuplicates(plan.accounts, ({ userId }) => userId) ||
    new Set(plan.closedAccounts).size !== plan.closedAccounts.length ||
    hasDuplicates(plan.teams, ({ teamId }) => teamId) ||
    plan.teams.some(({ members }) => hasDuplicates(members, ({ userId }) => userId)) ||
    hasDuplicates(plan.retainItems, ({ itemId }) => itemId)
  ) {
    return { ok: false, reason: "duplicate" } as const;
  }

  const users = new Map(observed.accounts.map((account) => [account.userId, account]));
  const kept = new Map(plan.accounts.map((account) => [account.userId, account.role]));
  const closed = new Set(plan.closedAccounts);
  for (const userId of closed) {
    if (kept.has(userId)) return { ok: false, reason: "conflicting_closure" } as const;
    if (!users.has(userId)) return { ok: false, reason: "unknown_account" } as const;
  }
  for (const userId of kept.keys()) {
    const user = users.get(userId);
    if (!user) return { ok: false, reason: "unknown_account" } as const;
    if (
      !user.enabled ||
      user.state !== "active" ||
      user.recoveredIncarnation !== plan.restoreIncarnation
    ) {
      return { ok: false, reason: "unverified_account" } as const;
    }
  }
  if (!plan.accounts.some(({ role }) => role === "admin")) {
    return { ok: false, reason: "last_installation_admin" } as const;
  }

  const plannedTeams = new Map(plan.teams.map((team) => [team.teamId, team]));
  const teams: Array<TeamChange> = [];
  if (plannedTeams.size !== observed.teams.length) {
    return { ok: false, reason: "team_inventory" } as const;
  }
  for (const team of observed.teams) {
    const next = plannedTeams.get(team.teamId);
    if (!next) return { ok: false, reason: "team_inventory" } as const;
    const currentMembers = new Map(team.members.map(({ userId, role }) => [userId, role]));
    const retainedMembers = new Set(next.members.map(({ userId }) => userId));
    const putMembers: Array<Account> = [];
    for (const member of next.members) {
      const currentRole = currentMembers.get(member.userId);
      const addsOrPromotes =
        currentRole === undefined || (currentRole === "member" && member.role === "admin");
      if (
        users.get(member.userId)?.state !== "active" ||
        closed.has(member.userId) ||
        (addsOrPromotes && !kept.has(member.userId))
      ) {
        return { ok: false, reason: "invalid_team_member" } as const;
      }
      if (currentRole !== member.role) putMembers.push(member);
    }
    if (
      !next.archived &&
      !next.members.some(({ userId, role }) => role === "admin" && kept.has(userId))
    ) {
      return { ok: false, reason: "last_team_admin" } as const;
    }
    const removeMembers = team.members
      .filter(
        ({ userId }) =>
          !retainedMembers.has(userId) &&
          !(closed.has(userId) && users.get(userId)?.state !== "closed"),
      )
      .map(({ userId }) => userId);
    const archived = next.archived === team.archived ? null : next.archived;
    if (archived !== null || putMembers.length !== 0 || removeMembers.length !== 0) {
      teams.push({ teamId: team.teamId, archived, putMembers, removeMembers });
    }
  }

  const items = new Map(observed.items.map((item) => [item.itemId, item]));
  for (const item of plan.retainItems) {
    const current = items.get(item.itemId);
    if (current?.spaceId !== item.spaceId || current.version !== item.version) {
      return { ok: false, reason: "item_revision" } as const;
    }
    items.delete(item.itemId);
  }

  const closeAccounts: Array<string> = [];
  const disableAccounts: Array<string> = [];
  const accountRoles: Array<Account> = [];
  const accountAuthority: Array<{ userId: string; recoveredIncarnation: string | null }> = [];
  for (const account of observed.accounts) {
    const nextRole = kept.get(account.userId);
    const closing = closed.has(account.userId) && account.state !== "closed";
    const disabling = !closing && nextRole === undefined && account.enabled;
    const recoveredIncarnation = nextRole === undefined ? null : plan.restoreIncarnation;
    if (closing) closeAccounts.push(account.userId);
    if (disabling) disableAccounts.push(account.userId);
    if (nextRole !== undefined && nextRole !== account.role) {
      accountRoles.push({ userId: account.userId, role: nextRole });
    }
    if (
      closing ||
      disabling ||
      account.admittedIncarnation !== null ||
      account.recoveredIncarnation !== recoveredIncarnation
    ) {
      accountAuthority.push({ userId: account.userId, recoveredIncarnation });
    }
  }
  return {
    ok: true,
    changes: {
      closeAccounts,
      disableAccounts,
      accountRoles,
      accountAuthority,
      teams,
      purgeItems: [...items.keys()],
    },
  } as const;
}

export const fenceRestoredAuthority = Effect.fn("wsConnect.vaultRecovery.fence")(function* () {
  const db = yield* RelayDb.RelayDb;
  yield* db.$client.withTransaction(
    Effect.gen(function* () {
      yield* lockInstallation(db);
      yield* VaultState.withLockedState("update", (state) =>
        Effect.gen(function* () {
          yield* LocalAuth.revokeRestoredCredentials();
          yield* TeamHostAccess.revokeRestoredAccess();
          yield* VaultState.enterRestoreRecovery(state.restoreIncarnation);
          yield* VaultAudit.appendRecoveryFence;
        }),
      );
    }),
  );
});

export const fenceQuarantine = Effect.fn("wsConnect.vaultRecovery.fenceQuarantine")(function* (
  target: Database.DatabaseTarget,
) {
  const db = yield* RelayDb.RelayDb;
  yield* db.$client.withTransaction(
    Database.assertQuarantineDatabase(target).pipe(
      Effect.andThen(Database.assertMigrationLedger()),
      Effect.andThen(fenceRestoredAuthority()),
    ),
  );
});
