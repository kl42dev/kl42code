import {
  WsConnectAuditAction,
  WsConnectAuditDetails,
  WsConnectAuditState,
  WsConnectPersonalHostAuditAction,
} from "@t3tools/contracts/wsConnectAudit";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

type StateField = keyof typeof WsConnectAuditState.fields;
type DetailField = Exclude<keyof WsConnectAuditDetails, "before" | "after">;

const state = (keys: ReadonlyArray<StateField>) =>
  keys.length === 0
    ? Schema.optionalKey(Schema.Null)
    : Schema.optionalKey(Schema.NullOr(WsConnectAuditState.mapFields(Struct.pick(keys))));
const change = (before: ReadonlyArray<StateField>, after = before) => ({
  before: state(before),
  after: state(after),
});
const fields = (...keys: ReadonlyArray<DetailField>) =>
  Struct.pick(WsConnectAuditDetails.fields, keys);
const details = (...keys: readonly [DetailField, ...Array<DetailField>]) =>
  Schema.Struct(fields(...keys));

const invitation = details("accountId", "invitationPurpose");
const hostState = change(["revision", "status"]);
const membershipRole = change(["role"]);
const projectState = change(["name", "revision"]);
const placement = Schema.Struct({
  ...change(["kind", "revision"]),
  ...fields("projectId", "environmentId"),
});

const installationActions = {
  "account.bootstrap": Schema.Struct(change([], ["username", "role", "enabled"])),
  "account.create": Schema.Struct(change([], ["username", "role", "enabled", "accountState"])),
  "account.activate": Schema.Struct(change(["accountState"], ["accountState", "enabled"])),
  "account.rename": Schema.Struct(change(["username"])),
  "account.close": Schema.Struct({
    ...change(
      ["accountState", "enabled", "username"],
      ["accountState", "enabled", "username", "libraryDisposition"],
    ),
    ...fields("sessionsRevoked", "invitationsRevoked", "membershipsRemoved", "grantsRevoked"),
  }),
  "account.role": Schema.Struct({ ...change(["role"]), ...fields("invitationsRevoked") }),
  "account.status": Schema.Struct({
    ...change(["enabled"]),
    ...fields("sessionsRevoked", "invitationsRevoked"),
  }),
  "account.password_change": details("sessionsRevoked", "invitationsRevoked"),
  "account.password_reset": details("sessionsRevoked"),
  "account.logout": details("sessionsRevoked"),
  "account.logout_all": details("sessionsRevoked"),
  "account.recover": details("sessionsRevoked"),
  "invitation.issue": Schema.Struct({ ...invitation.fields, ...fields("invitationsRevoked") }),
  "invitation.redeem": invitation,
  "invitation.revoke": invitation,
  "host.disable": Schema.Struct({
    ...hostState,
    ...fields("challengesRevoked", "grantsRevoked", "linksRevoked"),
  }),
  "library.inspect": details("collection", "packageId"),
  "library.pull": details("packageId", "revisionId"),
  "library.delete": Schema.Struct({
    ...change(["libraryDisposition"]),
    ...fields("revisions", "projects", "placementsUnlinked"),
  }),
};

const teamActions = {
  "team.create": Schema.Struct(change([], ["name", "archivedAt"])),
  "team.rename": Schema.Struct(change(["name"])),
  "team.archive": Schema.Struct({
    ...change(["archivedAt"]),
    ...fields("challengesRevoked", "grantsRevoked", "linksRevoked"),
  }),
  "team.restore": Schema.Struct(change(["archivedAt"])),
  "membership.set": Schema.Struct(membershipRole),
  "membership.remove": Schema.Struct({
    ...change(["role"], []),
    ...fields("grantsRevoked"),
  }),
  "membership.recover": Schema.Struct(membershipRole),
  "host.start": Schema.Struct({ ...hostState, ...fields("environmentId") }),
  "host.complete": Schema.Struct(hostState),
  "host.link_start": Schema.Struct({ after: state(["approvalId", "profile"]) }),
  "host.link_approve": Schema.Struct({
    ...change(["approvalId", "profile"]),
    ...fields("grantsRevoked"),
  }),
  "host.link_detach": details("challengesRevoked", "grantsRevoked", "linksRevoked"),
  "host.grant_set": Schema.Struct({
    ...change(["enabled", "profile", "version"]),
    ...fields("accountId", "enrollmentId"),
  }),
  "library.revision_remove": Schema.Struct({ ...change(["name"], []), ...fields("packageId") }),
  "library.project_create": Schema.Struct(change([], ["name", "revision"])),
  "library.project_update": Schema.Struct(projectState),
  "library.project_remove": Schema.Struct(change(["name", "revision"], [])),
  "library.placement_set": placement,
  "library.placement_remove": placement,
};

const personalHostState = Schema.Struct({ ...hostState, ...fields("environmentId") });

const actionDetails: Record<
  WsConnectAuditAction | WsConnectPersonalHostAuditAction,
  Schema.ConstraintDecoder<WsConnectAuditDetails>
> = {
  ...installationActions,
  ...teamActions,
  "library.transfer": Schema.Struct({
    ...change(["libraryDisposition"]),
    ...fields("revisions", "deduplicatedRevisions", "projects", "placementsUnlinked"),
  }),
  "personal_host.enrolled": personalHostState,
  "personal_host.disabled": personalHostState,
};

const isKnownAction = Schema.is(
  Schema.Union([WsConnectAuditAction, WsConnectPersonalHostAuditAction]),
);
const decodeDetails = Record.map(actionDetails, (schema) => Schema.decodeUnknownOption(schema));
export const teamAuditActions = Object.keys(teamActions);

export const readAuditDetails = (action: string, stored: unknown): WsConnectAuditDetails =>
  isKnownAction(action) ? Option.getOrElse(decodeDetails[action](stored), () => ({})) : {};

export const readTransferReceipt = ({
  revisions,
  deduplicatedRevisions,
  projects,
}: WsConnectAuditDetails): WsConnectAuditDetails => ({
  ...(revisions !== undefined &&
  deduplicatedRevisions !== undefined &&
  deduplicatedRevisions <= revisions
    ? { revisions: revisions - deduplicatedRevisions }
    : {}),
  ...(projects !== undefined ? { projects } : {}),
});
