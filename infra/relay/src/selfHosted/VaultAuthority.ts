import { and, eq, sql } from "drizzle-orm";
import * as Effect from "effect/Effect";

import * as RelayDb from "../db.ts";
import { wsConnectTeamMembers } from "../persistence/wsConnectTeamSchema.ts";
import { wsVaultAccounts, type wsVaultState } from "../persistence/wsConnectVaultSchema.ts";
import type { LockedAccount } from "./AdminGuard.ts";
import { lockActiveMembership } from "./LegacyTeam.ts";
import type { VaultRing } from "./vaultKeyFiles.ts";
import { isExceptionMode, matchesKeyWitness } from "./VaultState.ts";

export const resetRestoredAccounts = Effect.fn("wsConnect.vaultAuthority.resetRestoredAccounts")(
  function* () {
    const db = yield* RelayDb.RelayDb;
    yield* db.$client`
      SELECT count(*) FROM (SELECT user_id FROM ws_vault_accounts ORDER BY user_id FOR UPDATE) AS locked
    `;
    yield* db.update(wsVaultAccounts).set({
      admittedIncarnation: null,
      recoveredIncarnation: null,
      authEpoch: sql`${wsVaultAccounts.authEpoch} + 1`,
    });
  },
);

export const lockRecoveryAccounts = Effect.fn("wsConnect.vaultAuthority.lockRecoveryAccounts")(
  function* (userId?: string) {
    const db = yield* RelayDb.RelayDb;
    return yield* db
      .select({
        userId: wsVaultAccounts.userId,
        recoveredIncarnation: wsVaultAccounts.recoveredIncarnation,
        admittedIncarnation: wsVaultAccounts.admittedIncarnation,
      })
      .from(wsVaultAccounts)
      .where(userId === undefined ? undefined : eq(wsVaultAccounts.userId, userId))
      .orderBy(wsVaultAccounts.userId)
      .for("update");
  },
);

export const replaceAccountAuthority = Effect.fn(
  "wsConnect.vaultAuthority.replaceAccountAuthority",
)(function* (
  userId: string,
  {
    recoveredIncarnation,
    admittedIncarnation = null,
  }: {
    readonly recoveredIncarnation: string | null;
    readonly admittedIncarnation?: string | null;
  } = { recoveredIncarnation: null },
) {
  const db = yield* RelayDb.RelayDb;
  yield* db
    .insert(wsVaultAccounts)
    .values({ userId, recoveredIncarnation, admittedIncarnation, authEpoch: 2n })
    .onConflictDoUpdate({
      target: wsVaultAccounts.userId,
      set: {
        recoveredIncarnation,
        admittedIncarnation,
        authEpoch: sql`${wsVaultAccounts.authEpoch} + 1`,
      },
    });
});

export type VaultAction =
  | "status"
  | "list_spaces"
  | "create"
  | "list_items"
  | "get_item"
  | "edit"
  | "set_archive"
  | "purge"
  | "reveal"
  | "read_audit"
  | "read_installation_audit";

export type VaultOwner =
  | { readonly kind: "private"; readonly ownerUserId: string }
  | { readonly kind: "team"; readonly teamId: string };

export type VaultAuthorityInput = {
  readonly state: Pick<typeof wsVaultState.$inferSelect, "lifecycle" | "restoreIncarnation">;
  readonly mode: typeof wsVaultState.$inferSelect.authorityMode;
  readonly ringMatches: boolean;
  readonly actor: Pick<LockedAccount, "userId" | "state" | "enabled" | "role"> | undefined;
  readonly admittedIncarnation: string | null;
  readonly action: VaultAction;
  readonly target:
    | "unresolved"
    | Extract<VaultOwner, { kind: "private" }>
    | (Extract<VaultOwner, { kind: "team" }> & {
        readonly active: boolean;
        readonly role: typeof wsConnectTeamMembers.$inferSelect.role | undefined;
      })
    | undefined;
};

type AuthorityRefusal =
  | "not_found"
  | "vault_unavailable"
  | "invalid_session"
  | "vault_not_admitted"
  | "forbidden";

export type VaultAuthorityDecision =
  | VaultOwner
  | { readonly kind: "resolve_scope" }
  | { readonly kind: "status"; readonly admitted: boolean }
  | { readonly kind: "spaces"; readonly actorId: string }
  | { readonly kind: "installation" }
  | { readonly kind: "deny"; readonly code: AuthorityRefusal };

const deny = (code: AuthorityRefusal): VaultAuthorityDecision => ({ kind: "deny", code });

export function decideVaultAuthority({
  state,
  mode,
  ringMatches,
  actor,
  admittedIncarnation,
  action,
  target,
}: VaultAuthorityInput): VaultAuthorityDecision {
  const availability = vaultAvailability(state, mode, ringMatches);
  if (availability !== undefined) return deny(availability);
  if (actor?.state !== "active" || !actor.enabled) return deny("invalid_session");

  const admitted = admittedIncarnation === state.restoreIncarnation;
  if (action === "status") return { kind: "status", admitted };
  if (!admitted) return deny("vault_not_admitted");
  if (action === "list_spaces") return { kind: "spaces", actorId: actor.userId };
  if (action === "read_installation_audit") {
    return actor.role === "admin" ? { kind: "installation" } : deny("forbidden");
  }
  if (target === "unresolved") return { kind: "resolve_scope" };
  if (target?.kind === "private" && target.ownerUserId === actor.userId) return target;
  if (target?.kind !== "team" || !target.active || target.role === undefined) {
    return deny("not_found");
  }
  if ((action === "purge" || action === "read_audit") && target.role !== "admin") {
    return deny("forbidden");
  }
  return { kind: "team", teamId: target.teamId };
}

export type VaultSpaceScope = VaultOwner & { readonly spaceId: string };

type VaultState = typeof wsVaultState.$inferSelect;
type VaultMode = VaultState["authorityMode"];
type AuthorityState = Pick<VaultState, "lifecycle" | "authorityMode">;

export function verifiedRecoveryAuthority(
  state: AuthorityState & Pick<VaultState, "restoreIncarnation">,
) {
  return {
    recoveredIncarnation: state.restoreIncarnation,
    admittedIncarnation: isExceptionMode(state) ? state.restoreIncarnation : null,
  };
}

function restrictsRemoteRecovery(state: AuthorityState): boolean {
  return state.lifecycle === "recovery" || isExceptionMode(state);
}

export type InvitationStage =
  | "issue"
  | "redeem"
  | "ticket_precheck"
  | "completion_precheck"
  | "completion_commit";

export function decideRemoteInvitation(
  state: AuthorityState,
  purpose: "activate" | "reset",
  stage: InvitationStage,
) {
  if (
    !restrictsRemoteRecovery(state) ||
    (purpose === "activate" && state.lifecycle !== "recovery")
  ) {
    return "allow";
  }
  if (stage === "issue") return "invitation_not_applicable";
  return stage === "redeem" ? "invalid_invitation" : "invalid_activation_ticket";
}

type RosterCheck =
  | { readonly kind: "precheck" | "recover"; readonly state: AuthorityState }
  | {
      readonly kind: "team_role";
      readonly role: typeof wsConnectTeamMembers.$inferSelect.role | undefined;
    };

export function decideRosterWrite(actorRole: LockedAccount["role"], check: RosterCheck) {
  if (check.kind === "team_role") {
    if (check.role === "admin") return { kind: "allow" } as const;
    return {
      kind: "refuse",
      code:
        check.role === undefined && actorRole !== "admin"
          ? "team_not_found"
          : "team_admin_required",
    } as const;
  }
  if (check.kind === "precheck") {
    return {
      kind:
        actorRole === "admin" && !restrictsRemoteRecovery(check.state)
          ? "installation"
          : "require_team_admin",
    } as const;
  }
  if (actorRole !== "admin") return { kind: "refuse", code: "admin_required" } as const;
  return restrictsRemoteRecovery(check.state)
    ? ({ kind: "refuse", code: "team_admin_required" } as const)
    : ({ kind: "installation" } as const);
}

export interface VaultAuthoritySelection {
  readonly selectMode?: (stored: VaultMode) => VaultMode;
  readonly selectAdmission?: (input: {
    readonly userId: string;
    readonly restoreIncarnation: string;
    readonly stored: string | null;
  }) => string | null;
}

function selectedMode(selection: VaultAuthoritySelection, state: VaultState): VaultMode {
  return selection.selectMode?.(state.authorityMode) ?? state.authorityMode;
}

function vaultAvailability(
  state: Pick<VaultState, "lifecycle">,
  mode: VaultMode,
  ringMatches: boolean,
): "not_found" | "vault_unavailable" | undefined {
  if (!isExceptionMode({ lifecycle: state.lifecycle, authorityMode: mode })) return "not_found";
  return ringMatches ? undefined : "vault_unavailable";
}

export interface VaultServingWitness {
  readonly ring: VaultRing;
  readonly expectedIncarnation?: string | undefined;
}

function matchesServingWitness(state: VaultState, witness: VaultServingWitness): boolean {
  return (
    (witness.expectedIncarnation === undefined ||
      witness.expectedIncarnation === state.restoreIncarnation) &&
    matchesKeyWitness(state, witness.ring)
  );
}

export function vaultAvailabilityUnderLock(
  selection: VaultAuthoritySelection,
  state: VaultState,
  witness: VaultServingWitness,
) {
  return vaultAvailability(
    state,
    selectedMode(selection, state),
    matchesServingWitness(state, witness),
  );
}

export const resolveVaultAuthority = Effect.fn("wsConnect.vaultAuthority.resolve")(function* <E, R>(
  selection: VaultAuthoritySelection,
  witness: VaultServingWitness,
  state: VaultState,
  actor: LockedAccount,
  action: VaultAction,
  readOwner: Effect.Effect<VaultOwner | undefined, E, R>,
) {
  const db = yield* RelayDb.RelayDb;
  const [account] = yield* db
    .select({ admittedIncarnation: wsVaultAccounts.admittedIncarnation })
    .from(wsVaultAccounts)
    .where(eq(wsVaultAccounts.userId, actor.userId))
    .for("share");
  const stored = account?.admittedIncarnation ?? null;
  const admittedIncarnation = selection.selectAdmission
    ? selection.selectAdmission({
        userId: actor.userId,
        restoreIncarnation: state.restoreIncarnation,
        stored,
      })
    : stored;

  const facts = {
    state,
    actor,
    action,
    admittedIncarnation,
    mode: selectedMode(selection, state),
    ringMatches: matchesServingWitness(state, witness),
  };
  const preliminary = decideVaultAuthority({ ...facts, target: "unresolved" });
  if (preliminary.kind !== "resolve_scope") return preliminary;

  const owner = yield* readOwner;
  if (owner?.kind === "team" && action === "create") {
    const [membership] = yield* db
      .select({ role: wsConnectTeamMembers.role })
      .from(wsConnectTeamMembers)
      .where(
        and(
          eq(wsConnectTeamMembers.teamId, owner.teamId),
          eq(wsConnectTeamMembers.userId, actor.userId),
        ),
      );
    if (!membership) return decideVaultAuthority({ ...facts, target: undefined });
  }
  const membership =
    owner?.kind === "team"
      ? yield* lockActiveMembership(db, actor.userId, owner.teamId)
      : undefined;
  const target =
    owner?.kind === "team"
      ? { ...owner, active: membership !== undefined, role: membership?.role }
      : owner;
  return decideVaultAuthority({ ...facts, target });
});
