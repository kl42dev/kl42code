// @effect-diagnostics nodeBuiltinImport:off -- Recovery checks owned files by descriptor and hashes their exact bytes.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { WsConnectUsername, type WsConnectRole } from "@t3tools/contracts/wsConnectAuth";
import { parseUnambiguousJson } from "@t3tools/contracts/library";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as RelayDb from "../db.ts";
import * as TeamHostAccess from "../team-hosts/TeamHostAccess.ts";
import { lockInstallation } from "./AdminGuard.ts";
import * as Database from "./Database.ts";
import * as LocalAuth from "./LocalAuth.ts";
import * as Teams from "./Teams.ts";
import * as VaultAudit from "./VaultAudit.ts";
import * as VaultAuthority from "./VaultAuthority.ts";
import * as VaultItems from "./VaultItems.ts";
import * as VaultState from "./VaultState.ts";
import {
  assertVaultFileTarget,
  decodeVaultRing,
  isVaultKeyId,
  maximumRingBytes,
  readVaultFile,
  vaultPathsOverlap,
  VaultKeyFileError,
} from "./vaultKeyFiles.ts";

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
  const teams: Array<Teams.RecoveryRosterChange> = [];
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

export class VaultRecoveryError extends Schema.TaggedError<
  VaultRecoveryError,
  { readonly brand: unique symbol }
>()("VaultRecoveryError", { message: Schema.String }) {}

interface RecoveryCommand {
  readonly target: Database.DatabaseTarget;
  readonly operatorLabel: string;
}

const checkOperator = Effect.fn("wsConnect.vaultRecovery.checkOperator")(function* (label: string) {
  if (!VaultAudit.isOperatorLabel(label)) {
    return yield* new VaultRecoveryError({
      message: "Use a nonblank operator label of at most 64 UTF-8 bytes with printable characters.",
    });
  }
});

const recoveryRequired = new VaultRecoveryError({
  message:
    "This operation requires a quarantine database in Vault recovery with authority disabled.",
});

const withQuarantineState = Effect.fn("wsConnect.vaultRecovery.withQuarantineState")(function* <
  A,
  E,
  R,
>(
  target: Database.DatabaseTarget,
  lock: "share" | "update",
  use: (state: VaultState.LockedState) => Effect.Effect<A, E, R>,
) {
  const db = yield* RelayDb.RelayDb;
  return yield* db.$client.withTransaction(
    Effect.gen(function* () {
      yield* Database.assertQuarantineDatabase(target);
      yield* Database.assertMigrationLedger();
      yield* lockInstallation(db);
      const state = yield* VaultState.lockState(lock);
      return yield* use(state);
    }),
  );
});

export const recoverAccount = Effect.fn("wsConnect.vaultRecovery.recoverAccount")(function* (
  input: RecoveryCommand & {
    readonly username: string;
    readonly password: Redacted.Redacted<string>;
  },
) {
  yield* checkOperator(input.operatorLabel);
  const auth = yield* LocalAuth.LocalAuth;
  const replacePassword = yield* auth.prepareRecoveryPassword(input);
  yield* withQuarantineState(input.target, "share", (state) =>
    Effect.gen(function* () {
      const authority = VaultAuthority.verifiedRecoveryAuthority(state);
      const subjectUserId = yield* replacePassword(authority);
      if (state.lifecycle === "recovery") {
        yield* VaultState.invalidateRecoveryReceipt(state.restoreIncarnation);
      }
      const event = { operatorLabel: input.operatorLabel, subjectUserId };
      yield* VaultAudit.appendInstallationEvent({ ...event, action: "recover_account" });
      if (authority.admittedIncarnation !== null) {
        yield* VaultAudit.appendInstallationEvent({ ...event, action: "admit_account" });
      }
    }),
  );
});

const isUsername = Schema.is(WsConnectUsername);

export const recoverTeam = Effect.fn("wsConnect.vaultRecovery.recoverTeam")(function* (
  input: RecoveryCommand & {
    readonly teamId: string;
    readonly username: string;
    readonly role: WsConnectRole;
  },
) {
  yield* checkOperator(input.operatorLabel);
  if (!isVaultKeyId(input.teamId) || !isUsername(input.username)) {
    return yield* new VaultRecoveryError({
      message: "Use a canonical Team ID and a WS Connect username.",
    });
  }
  return yield* withQuarantineState(input.target, "share", (state) =>
    Effect.gen(function* () {
      if (state.lifecycle !== "recovery" && !VaultAuthority.isExceptionMode(state)) {
        return yield* new VaultRecoveryError({
          message: "Local Team recovery requires Vault recovery or ready/exception mode.",
        });
      }
      const user = yield* LocalAuth.lockRecoveryUser(input.username);
      if (!user?.enabled || user.state !== "active") {
        return yield* new VaultRecoveryError({
          message: "Team recovery requires an active enabled account.",
        });
      }
      yield* VaultAuthority.lockRecoveryAccounts(user.userId);
      const changed = yield* Teams.recoverMember(input.teamId, user.userId, input.role);
      if (changed) {
        if (state.lifecycle === "recovery") {
          yield* VaultState.invalidateRecoveryReceipt(state.restoreIncarnation);
        }
        yield* VaultAudit.appendInstallationEvent({
          action: "team_recover",
          operatorLabel: input.operatorLabel,
          teamId: input.teamId,
          subjectUserId: user.userId,
        });
      }
      return changed;
    }),
  );
});

const maximumPlanBytes = 16 * 1024 * 1024;
const invalidPlanFile = new VaultRecoveryError({
  message:
    "Use an owned, checked regular plan file of at most 16 MiB without symlinks or group or other write access.",
});
const invalidPlanFormat = new VaultRecoveryError({
  message:
    "The Vault plan file must contain one strict version-one plan with unambiguous UTF-8 JSON.",
});
const changedPlan = new VaultRecoveryError({
  message:
    "The Vault plan digest changed or did not match. Preview the current plan before applying.",
});
const decodePlan = Schema.decodeUnknownOption(VaultReconcilePlan, { onExcessProperty: "error" });

function samePlanFile(first: NodeFS.BigIntStats, second: NodeFS.BigIntStats) {
  return (
    first.dev === second.dev &&
    first.ino === second.ino &&
    first.uid === second.uid &&
    first.mode === second.mode &&
    first.size === second.size &&
    first.mtimeNs === second.mtimeNs &&
    first.ctimeNs === second.ctimeNs
  );
}

function readPlanBytes(file: string) {
  const path = NodePath.resolve(file);
  if (NodeFS.realpathSync(path) !== path) throw invalidPlanFile;
  const descriptor = NodeFS.openSync(
    path,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
  );
  try {
    const stat = NodeFS.fstatSync(descriptor, { bigint: true });
    const owner = process.getuid?.();
    if (
      !stat.isFile() ||
      owner === undefined ||
      stat.uid !== BigInt(owner) ||
      (stat.mode & 0o022n) !== 0n ||
      stat.size < 1n ||
      stat.size > BigInt(maximumPlanBytes)
    ) {
      throw invalidPlanFile;
    }
    const bytes = Buffer.alloc(Number(stat.size) + 1);
    let used = 0;
    while (used < bytes.length) {
      const read = NodeFS.readSync(descriptor, bytes, used, bytes.length - used, used);
      if (read === 0) break;
      used += read;
    }
    if (
      used !== Number(stat.size) ||
      !samePlanFile(stat, NodeFS.fstatSync(descriptor, { bigint: true })) ||
      NodeFS.realpathSync(path) !== path ||
      !samePlanFile(stat, NodeFS.lstatSync(path, { bigint: true }))
    ) {
      throw invalidPlanFile;
    }
    return bytes.subarray(0, used);
  } finally {
    NodeFS.closeSync(descriptor);
  }
}

const readPlan = Effect.fn("wsConnect.vaultRecovery.readPlan")(function* (file: string) {
  const bytes = yield* Effect.try({ try: () => readPlanBytes(file), catch: () => invalidPlanFile });
  const sha256 = NodeCrypto.createHash("sha256").update(bytes).digest();
  const json = yield* Effect.try({
    try: () =>
      parseUnambiguousJson(
        new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
      ),
    catch: () => invalidPlanFormat,
  });
  const plan = json.ok ? decodePlan(json.value) : Option.none();
  if (Option.isNone(plan)) return yield* invalidPlanFormat;
  return { plan: plan.value, sha256, digest: `sha256:${sha256.toString("hex")}` };
});

const reconcileRefusals = {
  wrong_incarnation: "The plan belongs to a different restore incarnation.",
  duplicate: "The plan repeats an account, closure, Team, member or item identifier.",
  conflicting_closure: "The plan keeps an account it also closes.",
  unknown_account: "The plan refers to an unknown account.",
  unverified_account:
    "Every retained account must be active, enabled and freshly verified in this restore.",
  last_installation_admin: "The plan must retain at least one verified installation administrator.",
  team_inventory: "The plan must account for every restored Team and list only those Teams.",
  invalid_team_member: "The plan includes an ineligible roster entry.",
  last_team_admin: "Each active Team must retain at least one eligible administrator.",
  item_revision: "A retained item does not match the restored space and revision.",
} satisfies Record<
  Extract<ReturnType<typeof validateReconcilePlan>, { readonly ok: false }>["reason"],
  string
>;

export const reconcile = Effect.fn("wsConnect.vaultRecovery.reconcile")(function* (
  input: RecoveryCommand & {
    readonly planFile: string;
    readonly confirmDigest?: string | undefined;
  },
) {
  yield* checkOperator(input.operatorLabel);
  const checked = yield* readPlan(input.planFile);
  const apply = input.confirmDigest !== undefined;
  if (apply && input.confirmDigest !== checked.digest) return yield* changedPlan;
  const auth = yield* LocalAuth.LocalAuth;

  return yield* withQuarantineState(input.target, "update", (state) =>
    Effect.gen(function* () {
      if (state.lifecycle !== "recovery" || state.authorityMode !== "disabled") {
        return yield* recoveryRequired;
      }
      const current = apply ? yield* readPlan(input.planFile) : checked;
      if (apply && current.digest !== input.confirmDigest) return yield* changedPlan;
      const { plan, digest, sha256 } = current;
      const users = yield* LocalAuth.lockRecoveryUsers();
      const authorityRows = yield* VaultAuthority.lockRecoveryAccounts();
      const authority = new Map(authorityRows.map((row) => [row.userId, row]));
      const rosters = yield* Teams.lockRecoveryRosters();
      const items = yield* VaultItems.lockRecoveryInventory();
      const decision = validateReconcilePlan(plan, {
        restoreIncarnation: state.restoreIncarnation,
        accounts: users.map((user) => {
          const row = authority.get(user.userId);
          return {
            ...user,
            recoveredIncarnation: row?.recoveredIncarnation ?? null,
            admittedIncarnation: row?.admittedIncarnation ?? null,
          };
        }),
        teams: rosters,
        items,
      });
      if (!decision.ok)
        return yield* new VaultRecoveryError({ message: reconcileRefusals[decision.reason] });

      const { changes } = decision;
      const result = {
        digest,
        applied: apply,
        counts: {
          accounts: plan.accounts.length,
          closedAccounts: plan.closedAccounts.length,
          disabledAccounts: changes.disableAccounts.length,
          teams: plan.teams.length,
          archivedTeams: plan.teams.filter(({ archived }) => archived).length,
          rosterUpserts: changes.teams.reduce((total, team) => total + team.putMembers.length, 0),
          rosterRemovals: changes.teams.reduce(
            (total, team) => total + team.removeMembers.length,
            0,
          ),
          retainItems: plan.retainItems.length,
          purgeItems: changes.purgeItems.length,
        },
      };
      if (!apply) return result;
      const receipt = yield* VaultState.readRecoveryReceipt(state.restoreIncarnation);
      if (
        receipt?.kekGeneration === state.kekGeneration &&
        sha256.equals(receipt.evidenceDigest) &&
        Object.values(changes).every((rows) => rows.length === 0)
      ) {
        return result;
      }
      for (const { userId, recoveredIncarnation } of changes.accountAuthority) {
        yield* VaultAuthority.replaceAccountAuthority(userId, { recoveredIncarnation });
      }
      yield* auth.applyRecoveryAccounts(users, changes);
      yield* Teams.applyRecoveryRosters(changes.teams, rosters);
      yield* VaultItems.discardRecoveryItems(changes.purgeItems);
      yield* VaultAudit.appendInstallationEvent({
        action: "recovery_reconcile",
        operatorLabel: input.operatorLabel,
      });
      yield* VaultState.saveRecoveryReceipt(state, sha256, input.operatorLabel);
      return result;
    }),
  );
});

function loadRecoveryRing(liveFile: string | undefined, signerFile: string | undefined) {
  if (liveFile === undefined) return { status: "absent" } as const;
  try {
    if (signerFile && vaultPathsOverlap(liveFile, signerFile)) {
      throw new VaultKeyFileError("Use separate paths for the Vault keyring and Team Host signer.");
    }
    const { bytes, target } = readVaultFile(liveFile, maximumRingBytes);
    try {
      return { status: "loaded", ring: decodeVaultRing(bytes), target } as const;
    } finally {
      bytes.fill(0);
    }
  } catch (error) {
    return {
      status: "refused",
      message:
        error instanceof VaultKeyFileError
          ? error.message
          : "The configured Vault keyring could not be opened safely.",
    } as const;
  }
}

const modeRefusals = {
  not_ready: "Vault mode changes require a ready database.",
  wrong_mode: "The Vault database is already in the requested authority mode.",
  ring_mismatch: "Verify the matching Vault keyring and canaries before changing mode.",
  invalid_receipt: "The Vault reconciliation receipt does not match the ready database.",
} satisfies Record<
  Extract<ReturnType<typeof VaultState.decideVaultModeTransition>, { kind: "refuse" }>["reason"],
  string
>;

export const changeMode = Effect.fn("wsConnect.vaultRecovery.changeMode")(function* (
  input: RecoveryCommand & {
    readonly command: VaultState.VaultModeCommand;
    readonly liveFile: string | undefined;
    readonly signerFile: string | undefined;
  },
) {
  yield* checkOperator(input.operatorLabel);
  const loaded = yield* Effect.sync(() => loadRecoveryRing(input.liveFile, input.signerFile));
  return yield* withQuarantineState(input.target, "update", (state) =>
    Effect.gen(function* () {
      const ring = yield* VaultState.readVerifiedKeyWitness(
        state,
        loaded.status === "loaded" ? loaded.ring : undefined,
      );
      const receipt = yield* VaultState.readRecoveryReceipt(state.restoreIncarnation);
      const next = VaultState.decideVaultModeTransition({
        command: input.command,
        state,
        ring,
        receipt,
      });
      if (next.kind === "refuse") {
        return yield* new VaultRecoveryError({
          message:
            next.reason === "ring_mismatch" && loaded.status === "refused"
              ? loaded.message
              : modeRefusals[next.reason],
        });
      }
      if (loaded.status !== "loaded") return yield* Effect.die("Missing verified Vault key file.");
      yield* Effect.try({
        try: () => assertVaultFileTarget(loaded.target),
        catch: () =>
          new VaultRecoveryError({ message: "The Vault keyring changed during verification." }),
      });
      yield* LocalAuth.revokeInstallationCredentials(next.revokeCredentials);
      yield* VaultState.commitModeTransition(next);
      yield* VaultAudit.appendInstallationEvent({
        action: next.audit,
        operatorLabel: input.operatorLabel,
      });
      return { authorityMode: next.mode };
    }),
  );
});

const exitRefusals = {
  not_recovering: recoveryRequired.message,
  receipt_missing: "Apply a current Vault reconciliation plan before leaving recovery.",
  proof_changed: "The Vault state or reconciliation receipt changed. Verify recovery again.",
  not_empty: "A keyless Vault can leave recovery only with no canaries or retained items.",
  ring_mismatch:
    "The configured Vault keyring does not match the recovery generation and active key.",
  canary_mismatch:
    "The configured Vault keyring does not authenticate the complete recovery canary set.",
} satisfies Record<
  Extract<ReturnType<typeof VaultState.decideRecoveryExit>, { readonly ok: false }>["reason"],
  string
>;

const readExitEvidence = Effect.fn("wsConnect.vaultRecovery.readExitEvidence")(function* (
  state: VaultState.LockedState,
  ring: Extract<ReturnType<typeof loadRecoveryRing>, { status: "loaded" }> | undefined,
) {
  return {
    state,
    receipt: yield* VaultState.readRecoveryReceipt(state.restoreIncarnation),
    canaries: yield* VaultState.readCanaries((ring?.ring.keys.size ?? 0) + 1),
    ring: ring?.ring,
    hasItems: state.kekGeneration === 0n ? yield* VaultItems.hasRetainedItems() : false,
  };
});

export const exitRecovery = Effect.fn("wsConnect.vaultRecovery.exit")(function* (
  input: RecoveryCommand & {
    readonly liveFile: string | undefined;
    readonly signerFile: string | undefined;
  },
) {
  yield* checkOperator(input.operatorLabel);
  const loaded = yield* Effect.sync(() => loadRecoveryRing(input.liveFile, input.signerFile));
  const ring = loaded.status === "loaded" ? loaded : undefined;
  const previous = yield* withQuarantineState(input.target, "share", (state) =>
    Effect.gen(function* () {
      if (loaded.status === "refused") {
        return yield* new VaultRecoveryError({ message: loaded.message });
      }
      const evidence = yield* readExitEvidence(state, ring);
      const next = VaultState.decideRecoveryExit(evidence);
      if (!next.ok) return yield* new VaultRecoveryError({ message: exitRefusals[next.reason] });
      if (next.lifecycle === "ready") yield* VaultItems.authenticateRetainedItems(ring!.ring);
      return { state, receipt: evidence.receipt! };
    }),
  );

  return yield* withQuarantineState(input.target, "update", (state) =>
    Effect.gen(function* () {
      const evidence = yield* readExitEvidence(state, ring);
      const next = VaultState.decideRecoveryExit({ ...evidence, previous });
      if (!next.ok) return yield* new VaultRecoveryError({ message: exitRefusals[next.reason] });
      if (next.lifecycle === "ready") {
        yield* Effect.try({
          try: () => assertVaultFileTarget(ring!.target),
          catch: () =>
            new VaultRecoveryError({
              message: "The configured Vault keyring changed during recovery verification.",
            }),
        });
      }
      yield* VaultState.commitRecoveryExit(next);
      yield* VaultAudit.appendInstallationEvent({
        action: "recovery_exit",
        operatorLabel: input.operatorLabel,
      });
      return { lifecycle: next.lifecycle, authorityMode: "disabled" as const };
    }),
  );
});
