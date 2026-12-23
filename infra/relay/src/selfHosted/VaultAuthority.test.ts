import { describe, expect, it } from "vite-plus/test";

import { decideVaultAuthority, type VaultAuthorityInput } from "./VaultAuthority.ts";

const userId = "00000000-0000-4000-8000-000000000001";
const otherId = "00000000-0000-4000-8000-000000000002";
const teamId = "00000000-0000-4000-8000-000000000003";
const incarnation = "00000000-0000-4000-8000-000000000004";
const actor = { userId, state: "active", enabled: true, role: "member" } as const;
const state = { lifecycle: "ready", restoreIncarnation: incarnation } as const;
const privateTarget = { kind: "private", ownerUserId: userId } as const;
const teamMember = { kind: "team", teamId, role: "member", active: true } as const;
const teamAdmin = { ...teamMember, role: "admin" } as const;
const administrator = { ...actor, role: "admin" } as const;
const allowedPrivate = { kind: "private", ownerUserId: userId };
const allowedTeam = { kind: "team", teamId };
const baseline = {
  state,
  mode: "exception",
  ringMatches: true,
  actor,
  admittedIncarnation: incarnation,
  action: "reveal",
  target: privateTarget,
} satisfies VaultAuthorityInput;

describe("Vault authorization", () => {
  it.each([
    ["recovery", { state: { ...state, lifecycle: "recovery" } }, "not_found"],
    ["unprovisioned", { state: { ...state, lifecycle: "unprovisioned" } }, "not_found"],
    ["disabled", { mode: "disabled" }, "not_found"],
    ["ring mismatch", { ringMatches: false }, "vault_unavailable"],
    ["no account", { actor: undefined }, "invalid_session"],
    ["disabled account", { actor: { ...actor, enabled: false } }, "invalid_session"],
    ["closed account", { actor: { ...actor, state: "closed" } }, "invalid_session"],
    [
      "status before admission",
      { action: "status", admittedIncarnation: null },
      { kind: "status", admitted: false },
    ],
    ["admitted status", { action: "status" }, { kind: "status", admitted: true }],
    ["no admission", { admittedIncarnation: null }, "vault_not_admitted"],
    ["stale admission", { admittedIncarnation: otherId }, "vault_not_admitted"],
    ["space index", { action: "list_spaces" }, { kind: "spaces", actorId: userId }],
    ["absent scope", { target: undefined }, "not_found"],
    ["foreign private", { target: { kind: "private", ownerUserId: otherId } }, "not_found"],
    ["private owner", {}, allowedPrivate],
    ["archived Team", { target: { ...teamAdmin, active: false } }, "not_found"],
    ["no Team role", { target: { ...teamAdmin, role: undefined } }, "not_found"],
    ["Team member", { target: teamMember }, allowedTeam],
    ["Team member purge", { action: "purge", target: teamMember }, "forbidden"],
    ["Team member audit", { action: "read_audit", target: teamMember }, "forbidden"],
    ["Team admin purge", { action: "purge", target: teamAdmin }, allowedTeam],
    ["Team admin audit", { action: "read_audit", target: teamAdmin }, allowedTeam],
    ["ordinary account install audit", { action: "read_installation_audit" }, "forbidden"],
    [
      "installation admin audit",
      { action: "read_installation_audit", actor: administrator },
      { kind: "installation" },
    ],
    [
      "installation admin outside roster",
      { actor: administrator, target: { ...teamAdmin, role: undefined } },
      "not_found",
    ],
    [
      "installation admin with member role",
      { actor: administrator, action: "purge", target: teamMember },
      "forbidden",
    ],
  ] satisfies ReadonlyArray<readonly [string, Partial<VaultAuthorityInput>, unknown]>)(
    "%s",
    (_scenario, input, expected) => {
      expect(decideVaultAuthority({ ...baseline, ...input })).toEqual(
        typeof expected === "string" ? { kind: "deny", code: expected } : expected,
      );
    },
  );

  it.each([
    "create",
    "list_items",
    "get_item",
    "edit",
    "set_archive",
    "purge",
    "reveal",
    "read_audit",
  ] as const)("allows the Private owner to %s", (action) =>
    expect(decideVaultAuthority({ ...baseline, action })).toEqual(allowedPrivate),
  );

  it.each(["create", "list_items", "get_item", "edit", "set_archive", "reveal"] as const)(
    "allows an active Team member to %s",
    (action) =>
      expect(decideVaultAuthority({ ...baseline, target: teamMember, action })).toEqual(
        allowedTeam,
      ),
  );
});
