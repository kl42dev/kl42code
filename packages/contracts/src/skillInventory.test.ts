import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import inventory from "./__fixtures__/skillsS1Inventory.json" with { type: "json" };
import { ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES } from "./activePrompts.ts";
import { EnvironmentAuthorizationError } from "./auth.ts";
import {
  SKILL_INVENTORY_DELIVERY_CHANNELS,
  SKILL_INVENTORY_DISABLED_REASONS,
  SKILL_INVENTORY_ORIGINS,
  SKILL_INVENTORY_PROVENANCES,
  SKILL_INVENTORY_STATES,
  SkillInventoryError,
  SkillInventoryInput,
  SkillInventoryPage,
  SkillInventoryRow,
  SkillReadFileInput,
  SkillReadFileResult,
} from "./skillInventory.ts";

const encodeReadFileInput = Schema.encodeSync(SkillReadFileInput);
const decodeReadFileInput = Schema.decodeUnknownSync(SkillReadFileInput);
const decodeAuthorizationError = Schema.decodeUnknownSync(EnvironmentAuthorizationError);

describe("Skills inventory wire format", () => {
  it("round-trips requests and pages, including held, pending and truncated coverage", () => {
    const decodeInput = Schema.decodeUnknownSync(SkillInventoryInput);
    const encodeInput = Schema.encodeSync(SkillInventoryInput);
    const decodePage = Schema.decodeUnknownSync(SkillInventoryPage);
    const encodePage = Schema.encodeSync(SkillInventoryPage);
    for (const input of [inventory.first, inventory.next, inventory.badRefresh]) {
      expect(encodeInput(decodeInput(input))).toEqual(input);
    }
    for (const page of [
      inventory.page,
      inventory.final,
      inventory.heldOnly,
      inventory.partial,
      inventory.pending,
    ]) {
      expect(encodePage(decodePage(page))).toEqual(page);
    }
    expect(decodePage(inventory.page).nextCursor).toBe(inventory.next.cursor);
    expect(decodePage(inventory.final).rows[0]?.observations[0]?.shadowedByCopyId).toBe(
      decodePage(inventory.page).rows[0]?.copyId,
    );
  });

  it("round-trips optional placement data and keeps the S1 request and page compatible", () => {
    const { includePlacements: _includePlacements, ...inputFields } = SkillInventoryInput.fields;
    const {
      placement: _placement,
      copyLineage: _copyLineage,
      ...rowFields
    } = SkillInventoryRow.fields;
    const {
      placements: _placements,
      placementsTruncated: _placementsTruncated,
      ...pageFields
    } = SkillInventoryPage.fields;
    const decodeOldInput = Schema.decodeUnknownSync(Schema.Struct(inputFields));
    const decodeOldPage = Schema.decodeUnknownSync(
      Schema.Struct({ ...pageFields, rows: Schema.Array(Schema.Struct(rowFields)) }),
    );
    const decodeInput = Schema.decodeUnknownSync(SkillInventoryInput);
    const decodePage = Schema.decodeUnknownSync(SkillInventoryPage);
    const encodeInput = Schema.encodeSync(SkillInventoryInput);
    const encodePage = Schema.encodeSync(SkillInventoryPage);
    const enrichedInput = { ...inventory.first, includePlacements: true };
    expect(encodeInput(decodeInput(enrichedInput))).toEqual(enrichedInput);
    expect(decodeOldInput(enrichedInput)).toEqual(inventory.first);
    expect(decodeInput(decodeOldInput(enrichedInput))).toEqual(inventory.first);
    expect(() => decodeInput({ ...enrichedInput, includePlacements: "true" })).toThrow();

    const revisionId = `sha256:${"c".repeat(64)}`;
    const summary = {
      placementId: "1".repeat(32),
      mode: "copy",
      intent: "active",
      observation: "unverified",
      desiredRevisionId: revisionId,
      realizedRevisionId: revisionId,
    };
    const lineage = {
      packageId: "tools",
      revisionId,
      componentId: "review",
      status: "hint",
      spaceHint: "team:core",
    };
    const nonRowPlacements = [
      {
        ...summary,
        placementId: "2".repeat(32),
        mode: "link",
        observation: "missing",
        realizedRevisionId: null,
      },
      {
        ...summary,
        placementId: "3".repeat(32),
        mode: "link",
        intent: "unlinked",
        observation: "conflict",
      },
    ];
    const enrichedPage = {
      ...inventory.page,
      rows: [{ ...inventory.page.rows[0], placement: summary, copyLineage: lineage }],
      placements: nonRowPlacements,
      placementsTruncated: false,
    };
    expect(encodePage(decodePage(enrichedPage))).toEqual(enrichedPage);
    expect(decodeOldPage(enrichedPage)).toEqual(inventory.page);
    expect(decodePage(decodeOldPage(enrichedPage))).toEqual(inventory.page);
    expect(() =>
      decodePage({
        ...enrichedPage,
        placements: Array.from({ length: 65 }, () => ({ ...summary })),
      }),
    ).toThrow();
    for (const invalidRow of [
      { ...enrichedPage.rows[0], placement: { ...summary, placementId: "bad" } },
      { ...enrichedPage.rows[0], placement: { ...summary, observation: "found" } },
      { ...enrichedPage.rows[0], copyLineage: { ...lineage, packageId: "../private" } },
      { ...enrichedPage.rows[0], copyLineage: { ...lineage, spaceHint: "é".repeat(129) } },
    ]) {
      expect(() => decodePage({ ...enrichedPage, rows: [invalidRow] })).toThrow();
    }
  });

  it("keeps the canonical tags shared by consumers and accepts future tags", () => {
    expect(SKILL_INVENTORY_ORIGINS).toEqual(["provider", "supplemental"]);
    expect(SKILL_INVENTORY_STATES).toEqual(["active"]);
    expect(SKILL_INVENTORY_PROVENANCES).toEqual([
      "built-in",
      "admin",
      "managed",
      "plugin",
      "account-synced",
      "trash",
      "workspace",
      "user",
      "neutral",
    ]);
    expect(SKILL_INVENTORY_DELIVERY_CHANNELS).toEqual([
      "native",
      "push",
      "pull",
      "planned-library",
    ]);
    expect(SKILL_INVENTORY_DISABLED_REASONS).toEqual(["provider-disabled", "shadowed", "invalid"]);

    const decode = Schema.decodeUnknownSync(SkillInventoryRow);
    expect(decode(inventory.protectedRow)).toEqual(inventory.protectedRow);
    const [row] = inventory.page.rows;
    const future = {
      ...row,
      origin: "library",
      state: "parked",
      provenance: "materialized",
      observations: row!.observations.map((observation) => ({
        ...observation,
        pinKey: null,
        enabled: false,
        disabledReason: "not-installed",
        deliveryChannels: ["future-channel"],
      })),
    };
    expect(decode(future)).toEqual(future);
    expect(decode({ ...row, name: " Review " }).name).toBe("Review");
    expect(() => decode({ ...row, name: " " })).toThrow();
    expect(() => decode({ ...row, description: " " })).toThrow();
  });

  it("keeps file previews bounded and decodes typed inventory failures", () => {
    expect(encodeReadFileInput(decodeReadFileInput(inventory.read))).toEqual(inventory.read);
    const decode = Schema.decodeUnknownSync(SkillReadFileResult);
    const encode = Schema.encodeSync(SkillReadFileResult);
    for (const result of [
      inventory.found,
      inventory.invalidUtf8,
      inventory.truncated,
      ...inventory.unavailable,
    ]) {
      expect(encode(decode(result))).toEqual(result);
    }
    expect(() =>
      decode({
        ...inventory.found,
        content: "x".repeat(ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES + 1),
      }),
    ).toThrow();

    const decodeError = Schema.decodeUnknownSync(SkillInventoryError);
    const encodeError = Schema.encodeSync(SkillInventoryError);
    for (const failure of [
      inventory.expired,
      inventory.invalidCursor,
      inventory.snapshotChanged,
      inventory.targetUnavailable,
      inventory.io,
    ]) {
      expect(encodeError(decodeError(failure))).toEqual(failure);
    }
    expect(decodeAuthorizationError(inventory.denied)).toMatchObject(inventory.denied);
  });
});
