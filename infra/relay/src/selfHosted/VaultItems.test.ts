import { describe, expect, it } from "vite-plus/test";

import {
  decideVaultItemTransition,
  type VaultItemChange,
  type VaultItemState,
} from "./VaultItems.ts";

const itemId = "00000000-0000-4000-8000-000000000003";
const syntheticValue = "  fixture value\n  ";
const original = {
  metadata: {
    title: "Test item",
    tags: [],
    fields: [
      { id: "f_1", label: "First", type: "password" },
      { id: "f_2", label: "Second", type: "token" },
    ],
  },
  values: [
    { id: "f_1", value: syntheticValue },
    { id: "f_2", value: "fixture replacement" },
  ],
} as const;
const active = {
  itemId,
  version: 3,
  archived: false,
  nextFieldOrdinal: 5n,
  payload: original,
} satisfies VaultItemState;
const archived = { ...active, archived: true };
const edit = { title: "Update", tags: [], expectedVersion: 3 } as const;
const keep = { op: "keep", id: "f_1", label: "Keep" } as const;
const replace = {
  op: "replace",
  id: "f_2",
  label: "Replace",
  value: "  replace fixture ",
} as const;
const newField = { op: "new", label: "New", type: "text", value: "" } as const;
const editRequest = { action: "edit", input: { ...edit, fields: [keep] } } as const;
const archiveRequest = {
  action: "set_archive",
  input: { action: "archive", expectedVersion: 3 },
} as const;
const restoreRequest = {
  action: "set_archive",
  input: { action: "restore", expectedVersion: 3 },
} as const;
const revealRequest = { action: "reveal", input: { fieldId: "f_1", expectedVersion: 3 } } as const;
const purgeRequest = { action: "purge", input: { expectedVersion: 3 } } as const;
const maximumVersion = 2_147_483_647;

describe("Vault item transitions", () => {
  it.each([
    ["absent", undefined, revealRequest, "not_found"],
    [
      "CAS before payload",
      { ...active, payload: undefined },
      { ...revealRequest, input: { fieldId: "f_1", expectedVersion: 2 } },
      "version_conflict",
    ],
    ["archived edit", archived, editRequest, "invalid_state"],
    ["archived reveal", archived, revealRequest, "invalid_state"],
    ["active purge", active, purgeRequest, "invalid_state"],
    ["active restore", active, restoreRequest, "invalid_state"],
    ["archived archive", archived, archiveRequest, "invalid_state"],
    [
      "missing field",
      active,
      { ...revealRequest, input: { fieldId: "f_9", expectedVersion: 3 } },
      "not_found",
    ],
    ["unverified payload", { ...active, payload: undefined }, revealRequest, "vault_unavailable"],
    ["corrupt counter", { ...active, nextFieldOrdinal: 2n }, editRequest, "vault_unavailable"],
    [
      "version exhaustion",
      { ...active, version: maximumVersion },
      { ...editRequest, input: { ...editRequest.input, expectedVersion: maximumVersion } },
      "invalid_state",
    ],
    [
      "ordinal exhaustion",
      { ...active, nextFieldOrdinal: BigInt(Number.MAX_SAFE_INTEGER) },
      { ...editRequest, input: { ...edit, fields: [newField] } },
      "invalid_state",
    ],
    [
      "duplicate IDs",
      active,
      { ...editRequest, input: { ...edit, fields: [keep, keep] } },
      "invalid_input",
    ],
    [
      "unknown retained ID",
      active,
      { ...editRequest, input: { ...edit, fields: [{ ...keep, id: "f_4" }] } },
      "invalid_input",
    ],
    [
      "valid unique edit beyond stored byte cap",
      {
        ...active,
        nextFieldOrdinal: 19n,
        payload: {
          ...original,
          metadata: {
            ...original.metadata,
            fields: Array.from({ length: 16 }, (_, index) => ({
              id: `f_${index + 1}`,
              label: "a",
              type: "text" as const,
            })),
          },
          values: Array.from({ length: 16 }, (_, index) => ({
            id: `f_${index + 1}`,
            value: index < 5 ? "\u0001".repeat(4096) : "a",
          })),
        },
      },
      {
        ...editRequest,
        input: {
          ...edit,
          fields: Array.from({ length: 16 }, (_, index) =>
            index < 5
              ? { ...keep, id: `f_${index + 1}` }
              : {
                  ...replace,
                  id: `f_${index + 1}`,
                  value: index < 10 ? "\u0001".repeat(4096) : "a",
                },
          ),
        },
      },
      "invalid_input",
    ],
  ] satisfies ReadonlyArray<
    readonly [string, VaultItemState | undefined, VaultItemChange, string]
  >)("%s", (_name, row, request, code) =>
    expect(decideVaultItemTransition(row, request)).toEqual({ kind: "deny", code }),
  );

  it("allocates sequential fields and version one at create", () => {
    expect(
      decideVaultItemTransition(undefined, {
        action: "create",
        input: {
          space: { kind: "private" },
          itemId,
          kind: "note",
          title: original.metadata.title,
          fields: [
            { type: "password", label: "First", value: syntheticValue },
            { type: "token", label: "Second", value: "fixture replacement" },
          ],
        },
      }),
    ).toEqual({
      kind: "write",
      audit: "create",
      version: 1,
      archived: false,
      nextFieldOrdinal: 3n,
      payload: original,
    });
  });

  it("orders keep, replace and new, preserves types and never recycles omitted IDs", () => {
    const changed = decideVaultItemTransition(active, {
      action: "edit",
      input: { ...edit, fields: [newField, replace, keep] },
    });
    expect(changed).toEqual({
      kind: "write",
      audit: "edit",
      version: 4,
      archived: false,
      nextFieldOrdinal: 6n,
      payload: {
        metadata: {
          title: edit.title,
          tags: [],
          fields: [
            { id: "f_5", label: "New", type: "text" },
            { id: "f_2", label: "Replace", type: "token" },
            { id: "f_1", label: "Keep", type: "password" },
          ],
        },
        values: [
          { id: "f_5", value: "" },
          { id: "f_2", value: replace.value },
          { id: "f_1", value: syntheticValue },
        ],
      },
    });
    const removed = decideVaultItemTransition(active, editRequest);
    expect(removed.kind === "write" && removed.payload.metadata.fields.map(({ id }) => id)).toEqual(
      ["f_1"],
    );
  });

  it.each([
    ["archive", active, archiveRequest, true],
    ["restore", archived, restoreRequest, false],
  ] as const)(
    "plans %s with a new version and the same payload and counter",
    (audit, row, request, state) => {
      expect(decideVaultItemTransition(row, request)).toEqual({
        kind: "write",
        audit,
        version: 4,
        archived: state,
        nextFieldOrdinal: 5n,
        payload: original,
      });
    },
  );

  it("plans purge without opening the envelope and reveal without changing the version", () => {
    expect(decideVaultItemTransition({ ...archived, payload: undefined }, purgeRequest)).toEqual({
      kind: "purge",
      version: 3,
      audit: "delete",
    });
    expect(decideVaultItemTransition(active, revealRequest)).toEqual({
      kind: "reveal",
      version: 3,
      audit: "reveal",
      result: { itemId, version: 3, fieldId: "f_1", value: syntheticValue },
    });
  });
});
