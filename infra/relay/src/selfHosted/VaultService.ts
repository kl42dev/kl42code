import {
  decodeVaultCursor,
  encodeVaultCursor,
  WS_CONNECT_VAULT_LIMITS,
  WsConnectVaultAuditCursor,
  WsConnectVaultAuditQuery,
  WsConnectVaultCreateItem,
  WsConnectVaultEditItem,
  WsConnectVaultError,
  WsConnectVaultId,
  WsConnectVaultItemsCursor,
  WsConnectVaultItemsQuery,
  WsConnectVaultPurgeItem,
  WsConnectVaultRevealField,
  WsConnectVaultSetArchive,
  WsConnectVaultSpaceCursor,
  WsConnectVaultSpaceQuery,
  type WsConnectVaultAuditPage,
  type WsConnectVaultItemPage,
  type WsConnectVaultSpacePage,
} from "@t3tools/contracts/wsConnectVault";
import { and, eq, exists, gt, inArray, isNull, or } from "drizzle-orm";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as RelayDb from "../db.ts";
import {
  wsConnectTeamMembers as members,
  wsConnectTeams as teams,
} from "../persistence/wsConnectTeamSchema.ts";
import { wsVaultSpaces as spaces } from "../persistence/wsConnectVaultSchema.ts";
import * as LocalAuth from "./LocalAuth.ts";
import * as VaultAudit from "./VaultAudit.ts";
import {
  resolveVaultAuthority,
  vaultAvailabilityUnderLock,
  type VaultAuthoritySelection,
  type VaultOwner,
  type VaultServingWitness,
  type VaultSpaceScope,
} from "./VaultAuthority.ts";
import {
  applyVaultItemChange,
  VaultItemsError,
  listVaultItems,
  readVaultItem,
  type VaultItemChange,
} from "./VaultItems.ts";
import type { VaultRing } from "./vaultKeyFiles.ts";
import * as VaultState from "./VaultState.ts";

export class VaultServiceError extends Schema.TaggedError<
  VaultServiceError,
  { readonly brand: unique symbol }
>()("VaultServiceError", {
  ...WsConnectVaultError.fields,
  absent: Schema.optionalKey(Schema.Boolean),
}) {}

export interface VaultServiceOptions extends VaultServingWitness {
  readonly authority: VaultAuthoritySelection;
}

type SpaceTarget = { readonly spaceId: string };
type ItemTarget = SpaceTarget & { readonly itemId: string };
export type VaultCommand =
  | { readonly action: "status" }
  | { readonly action: "list_spaces"; readonly query: typeof WsConnectVaultSpaceQuery.Type }
  | ({
      readonly action: "list_items";
      readonly query: typeof WsConnectVaultItemsQuery.Type;
    } & SpaceTarget)
  | ({ readonly action: "get_item" } & ItemTarget)
  | Extract<VaultItemChange, { action: "create" }>
  | (Exclude<VaultItemChange, { action: "create" }> & ItemTarget)
  | ({
      readonly action: "read_audit";
      readonly query: typeof WsConnectVaultAuditQuery.Type;
    } & SpaceTarget)
  | {
      readonly action: "read_installation_audit";
      readonly query: typeof WsConnectVaultAuditQuery.Type;
    };

const isVaultItemsError = Schema.is(VaultItemsError);
const invalidInput = () => new VaultServiceError({ code: "invalid_input" });
const notFound = () => new VaultServiceError({ code: "not_found" });

function makeValidator<S extends Schema.Decoder<unknown>>(schema: S) {
  const decode = Schema.decodeUnknownOption(schema, { onExcessProperty: "error" });
  return (input: unknown) => Effect.fromOption(decode(input)).pipe(Effect.mapError(invalidInput));
}

const validateId = makeValidator(WsConnectVaultId);
const validateCreate = makeValidator(WsConnectVaultCreateItem);
const validateEdit = makeValidator(WsConnectVaultEditItem);
const validateArchive = makeValidator(WsConnectVaultSetArchive);
const validatePurge = makeValidator(WsConnectVaultPurgeItem);
const validateReveal = makeValidator(WsConnectVaultRevealField);
const validateSpaceQuery = makeValidator(WsConnectVaultSpaceQuery);
const validateItemsQuery = makeValidator(WsConnectVaultItemsQuery);
const validateAuditQuery = makeValidator(WsConnectVaultAuditQuery);

function checkCursor<S extends Schema.Decoder<unknown>>(schema: S, cursor: string | undefined) {
  if (cursor === undefined) return Effect.undefined;
  return Effect.fromOption(Option.fromUndefinedOr(decodeVaultCursor(schema, cursor))).pipe(
    Effect.mapError(invalidInput),
  );
}

const prepareCommand = Effect.fn("wsConnect.vaultService.prepare")(function* (
  command: VaultCommand,
) {
  if ("spaceId" in command) yield* validateId(command.spaceId);
  if ("itemId" in command) yield* validateId(command.itemId);
  switch (command.action) {
    case "status":
    case "get_item":
      return command;
    case "create":
      return { ...command, input: yield* validateCreate(command.input) };
    case "edit":
      return { ...command, input: yield* validateEdit(command.input) };
    case "set_archive":
      return { ...command, input: yield* validateArchive(command.input) };
    case "purge":
      return { ...command, input: yield* validatePurge(command.input) };
    case "reveal":
      return { ...command, input: yield* validateReveal(command.input) };
    case "list_spaces": {
      const query = yield* validateSpaceQuery(command.query);
      const cursor = yield* checkCursor(WsConnectVaultSpaceCursor, query.cursor);
      return { ...command, limit: query.limit ?? WS_CONNECT_VAULT_LIMITS.pageSize, cursor };
    }
    case "list_items": {
      const query = yield* validateItemsQuery(command.query);
      const cursor = yield* checkCursor(WsConnectVaultItemsCursor, query.cursor);
      return {
        ...command,
        limit: query.limit ?? WS_CONNECT_VAULT_LIMITS.pageSize,
        archived: query.archived ?? false,
        cursor,
      };
    }
    case "read_audit":
    case "read_installation_audit": {
      const query = yield* validateAuditQuery(command.query);
      const cursor = yield* checkCursor(WsConnectVaultAuditCursor, query.cursor);
      return { ...command, limit: query.limit ?? WS_CONNECT_VAULT_LIMITS.pageSize, cursor };
    }
  }
});

const ownerFilter = (owner: VaultOwner) =>
  and(
    eq(spaces.kind, owner.kind),
    owner.kind === "private"
      ? eq(spaces.ownerUserId, owner.ownerUserId)
      : eq(spaces.teamId, owner.teamId),
  );

const findSpaceOwner = Effect.fn("wsConnect.vaultService.findOwner")(function* (
  db: RelayDb.RelayDb["Service"],
  spaceId: string,
  actorId: string,
) {
  // The selector is a lookup only. The authorized owner is rechecked when locking the space.
  const [row] = yield* db
    .select({ kind: spaces.kind, ownerUserId: spaces.ownerUserId, teamId: spaces.teamId })
    .from(spaces)
    .where(
      and(
        eq(spaces.spaceId, spaceId),
        or(
          eq(spaces.ownerUserId, actorId),
          exists(
            db
              .select({ teamId: members.teamId })
              .from(members)
              .where(and(eq(members.teamId, spaces.teamId), eq(members.userId, actorId))),
          ),
        ),
      ),
    );
  if (row?.kind === "private" && row.ownerUserId !== null) {
    return { kind: "private", ownerUserId: row.ownerUserId } as const;
  }
  if (row?.kind === "team" && row.teamId !== null)
    return { kind: "team", teamId: row.teamId } as const;
  return undefined;
});

const lockSpace = Effect.fn("wsConnect.vaultService.lockSpace")(function* (
  db: RelayDb.RelayDb["Service"],
  owner: VaultOwner,
  existingSpaceId?: string,
) {
  if (existingSpaceId === undefined) {
    yield* db.insert(spaces).values(owner).onConflictDoNothing();
  }
  const [space] = yield* db
    .select({ spaceId: spaces.spaceId })
    .from(spaces)
    .where(
      and(
        ownerFilter(owner),
        existingSpaceId === undefined ? undefined : eq(spaces.spaceId, existingSpaceId),
      ),
    )
    .for("share");
  if (!space) return yield* notFound();
  return { ...owner, spaceId: space.spaceId };
});

const readSpaces = Effect.fn("wsConnect.vaultService.readSpaces")(function* (
  db: RelayDb.RelayDb["Service"],
  actorId: string,
  limit: number,
  cursor: WsConnectVaultSpaceCursor | undefined,
) {
  if (cursor !== undefined && cursor[0] !== actorId) return yield* invalidInput();
  const after = cursor?.[1];
  const includePrivate = cursor === undefined;
  const teamSlots = limit - (includePrivate ? 1 : 0);
  const roster = db
    .select({ teamId: members.teamId })
    .from(members)
    .where(and(eq(members.teamId, teams.id), eq(members.userId, actorId)));
  const activeTeams = yield* db
    .select({ teamId: teams.id })
    .from(teams)
    .where(and(isNull(teams.archivedAt), after ? gt(teams.id, after) : undefined, exists(roster)))
    .orderBy(teams.id)
    .limit(teamSlots + 1)
    .for("share", { of: teams });
  const teamIds = activeTeams.map(({ teamId }) => teamId);
  const lockedMembers =
    teamIds.length === 0
      ? []
      : yield* db
          .select({ teamId: members.teamId })
          .from(members)
          .where(and(eq(members.userId, actorId), inArray(members.teamId, teamIds)))
          .orderBy(members.teamId)
          .for("share");
  const pageTeams = lockedMembers.slice(0, teamSlots);
  const ownScope = includePrivate ? eq(spaces.ownerUserId, actorId) : undefined;
  const teamScope =
    pageTeams.length !== 0
      ? inArray(
          spaces.teamId,
          pageTeams.map(({ teamId }) => teamId),
        )
      : undefined;
  const spaceFilter = or(ownScope, teamScope);
  const rows =
    spaceFilter === undefined
      ? []
      : yield* db
          .select({ spaceId: spaces.spaceId, teamId: spaces.teamId })
          .from(spaces)
          .where(spaceFilter)
          .orderBy(spaces.spaceId)
          .for("share");
  const byTeam = new Map(rows.map(({ teamId, spaceId }) => [teamId, spaceId]));
  const page: Array<WsConnectVaultSpacePage["spaces"][number]> = [];
  if (includePrivate) page.push({ kind: "private", spaceId: byTeam.get(null) ?? null });
  for (const { teamId } of pageTeams)
    page.push({ kind: "team", teamId, spaceId: byTeam.get(teamId) ?? null });
  const nextCursor =
    lockedMembers.length > teamSlots
      ? encodeVaultCursor([actorId, pageTeams.at(-1)?.teamId ?? null])
      : undefined;
  return {
    spaces: page,
    ...(nextCursor === undefined ? {} : { nextCursor }),
  } satisfies WsConnectVaultSpacePage;
});

const readItems = Effect.fn("wsConnect.vaultService.readItems")(function* (
  ring: VaultRing,
  actorId: string,
  spaceId: string,
  archived: boolean,
  limit: number,
  cursor: WsConnectVaultItemsCursor | undefined,
) {
  if (cursor && (cursor[0] !== actorId || cursor[1] !== spaceId || cursor[2] !== archived)) {
    return yield* invalidInput();
  }
  const page = yield* listVaultItems(spaceId, archived, limit, cursor, ring);
  const last = page.items.at(-1);
  return {
    items: page.items,
    ...(page.hasMore && last
      ? { nextCursor: encodeVaultCursor([actorId, spaceId, archived, last.updatedAt, last.itemId]) }
      : {}),
  } satisfies WsConnectVaultItemPage;
});

const readAudit = Effect.fn("wsConnect.vaultService.readAudit")(function* (
  scope: VaultSpaceScope | { readonly kind: "installation" },
  actorId: string,
  limit: number,
  cursor: WsConnectVaultAuditCursor | undefined,
) {
  const scopeId = scope.kind === "installation" ? null : scope.spaceId;
  if (cursor && (cursor[0] !== scope.kind || cursor[1] !== actorId || cursor[2] !== scopeId)) {
    return yield* invalidInput();
  }
  const page = yield* VaultAudit.readAuditPage(scope, limit, cursor?.[3]);
  const last = page.events.at(-1);
  return {
    events: page.events,
    ...(page.hasMore && last
      ? { nextCursor: encodeVaultCursor([scope.kind, actorId, scopeId, last.id]) }
      : {}),
  } satisfies WsConnectVaultAuditPage;
});

export const makeVaultService = Effect.fn("wsConnect.vaultService.make")(function* ({
  authority,
  ring,
  expectedIncarnation,
}: VaultServiceOptions) {
  const db = yield* RelayDb.RelayDb;
  const auth = yield* LocalAuth.LocalAuth;
  const pruner = yield* VaultAudit.makeVaultAuditPruner(db);

  const witness = { ring, expectedIncarnation };
  const checkAvailability = VaultState.withLockedState("share", (state) =>
    Effect.succeed(vaultAvailabilityUnderLock(authority, state, witness)),
  ).pipe(Effect.provideService(RelayDb.RelayDb, db));

  const requireServed = (state: Parameters<typeof vaultAvailabilityUnderLock>[1]) => {
    const code = vaultAvailabilityUnderLock(authority, state, witness);
    if (code === undefined) return Effect.void;
    return Effect.fail(
      new VaultServiceError({
        code,
        ...(code === "not_found" ? { absent: true } : {}),
      }),
    );
  };

  const transact = Effect.fn("wsConnect.vaultService.execute")(
    function* <E>(
      token: Redacted.Redacted<string>,
      prepared: Result.Result<Effect.Success<ReturnType<typeof prepareCommand>>, E>,
    ) {
      return yield* auth
        .withAccountSession(
          token,
          { lock: "share" },
          ({ actor, vaultState }) =>
            Effect.gen(function* () {
              const command = yield* Effect.fromResult(prepared);
              const owner =
                command.action === "create"
                  ? Effect.succeed(
                      command.input.space.kind === "private"
                        ? { kind: "private" as const, ownerUserId: actor.userId }
                        : command.input.space,
                    )
                  : "spaceId" in command
                    ? findSpaceOwner(db, command.spaceId, actor.userId)
                    : Effect.undefined;
              const scope = yield* resolveVaultAuthority(
                authority,
                witness,
                vaultState,
                actor,
                command.action,
                owner,
              );
              if (scope.kind === "deny") return yield* new VaultServiceError({ code: scope.code });
              if (scope.kind === "status")
                return { mode: "exception", admitted: scope.admitted } as const;
              if (scope.kind === "spaces" && command.action === "list_spaces") {
                return yield* readSpaces(db, scope.actorId, command.limit, command.cursor);
              }
              if (scope.kind === "installation" && command.action === "read_installation_audit") {
                return yield* readAudit(scope, actor.userId, command.limit, command.cursor);
              }
              if (scope.kind !== "private" && scope.kind !== "team") {
                return yield* Effect.die("Invalid Vault authority scope.");
              }
              if (command.action !== "create" && !("spaceId" in command)) {
                return yield* Effect.die("Missing Vault action target.");
              }

              const space = yield* lockSpace(
                db,
                scope,
                command.action === "create" ? undefined : command.spaceId,
              );
              switch (command.action) {
                case "get_item": {
                  const item = yield* readVaultItem(space.spaceId, command.itemId, ring);
                  if (!item) return yield* notFound();
                  return item;
                }
                case "list_items":
                  return yield* readItems(
                    ring,
                    actor.userId,
                    space.spaceId,
                    command.archived,
                    command.limit,
                    command.cursor,
                  );
                case "read_audit":
                  return yield* readAudit(space, actor.userId, command.limit, command.cursor);
                default: {
                  const change = yield* applyVaultItemChange(space.spaceId, ring, command);
                  if (change.kind === "deny")
                    return yield* new VaultServiceError({ code: change.code });
                  yield* VaultAudit.appendItemEvent(space, actor.userId, {
                    action: change.audit,
                    itemId: change.itemId,
                    version: change.version,
                  });
                  return change.result;
                }
              }
            }),
          requireServed,
        )
        .pipe(
          Effect.catchIf(isVaultItemsError, () =>
            Effect.fail(new VaultServiceError({ code: "vault_unavailable" })),
          ),
          Effect.provideService(RelayDb.RelayDb, db),
        );
    },
    Effect.tap(() => pruner.start()),
  );

  const execute = (token: Redacted.Redacted<string>, command: VaultCommand) =>
    prepareCommand(command).pipe(
      Effect.flatMap((prepared) => transact(token, Result.succeed(prepared))),
    );

  const executeRequest = Effect.fn("wsConnect.vaultService.executeRequest")(function* <E, R>(
    token: Redacted.Redacted<string>,
    input: Effect.Effect<VaultCommand, E, R>,
    { mutation }: { readonly mutation: boolean },
  ) {
    if (mutation) {
      yield* VaultState.withLockedState("share", (state) =>
        requireServed(state).pipe(Effect.andThen(auth.session(token))),
      ).pipe(Effect.provideService(RelayDb.RelayDb, db));
    }
    const prepared = yield* input.pipe(Effect.flatMap(prepareCommand), Effect.result);
    return yield* transact(token, prepared);
  });

  return { checkAvailability, execute, executeRequest };
});
