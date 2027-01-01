import { AuthTeamHostClientScopes, EnvironmentId } from "@t3tools/contracts";
import { TEAM_HOST_PERMISSIONS } from "@t3tools/contracts/teamHostAccess";
import * as Effect from "effect/Effect";

import {
  type PreparedConnection,
  TeamHostConnectionTarget,
  type TeamHostHttpAuthorization,
} from "./model.ts";

export const teamHostTarget = (
  overrides: Partial<ConstructorParameters<typeof TeamHostConnectionTarget>[0]> = {},
) =>
  new TeamHostConnectionTarget({
    environmentId: EnvironmentId.make("shared-environment"),
    label: "Shared host",
    origin: "https://lan.example.test",
    relayOrigin: "https://relay.example.test",
    accountId: "account-a",
    teamId: "team",
    teamName: "Team",
    enrollmentId: "enrollment",
    approvalId: null,
    grantId: "grant",
    profile: "trusted-operator",
    ...overrides,
  });

export const teamHostLease = (
  profile: TeamHostConnectionTarget["profile"],
  overrides: Partial<TeamHostHttpAuthorization> = {},
): TeamHostHttpAuthorization => ({
  _tag: "TeamHost",
  permissions:
    profile === "full-access" ? AuthTeamHostClientScopes : TEAM_HOST_PERMISSIONS[profile],
  expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
  valid: Effect.void,
  ended: Effect.never,
  release: Effect.void,
  expire: Effect.void,
  deny: () => Effect.void,
  request: () => Effect.die(new Error("The fixture lease sends no request.")),
  ...overrides,
});

export const teamHostPrepared = (
  target: TeamHostConnectionTarget,
  lease: TeamHostHttpAuthorization = teamHostLease(target.profile),
): PreparedConnection => ({
  environmentId: target.environmentId,
  label: target.label,
  httpBaseUrl: target.origin,
  socketUrl: `${target.origin.replace(/^https/u, "wss")}/ws`,
  target,
  httpAuthorization: lease,
});
