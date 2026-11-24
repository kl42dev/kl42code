import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { IdAllocatorV2, derive, layer } from "./IdAllocator.ts";

const REAL_OMP_SESSION_PATH =
  "/Users/klukacin/.omp/agent/sessions/--Users-klukacin-projects-t3code-project-repo--/2026-11-24T15-00-00-000Z_550e8400-e29b-41d4-a716-446655440000.jsonl";

describe("provider-derived IDs", () => {
  it.each([
    ["ordinary", "thread/item:1", "thread%2Fitem%3A1"],
    ["128 units", "x".repeat(128), "x".repeat(128)],
    [
      "real OMP session path (>128 units)",
      REAL_OMP_SESSION_PATH,
      encodeURIComponent(REAL_OMP_SESSION_PATH),
    ],
    [
      "inline image",
      "data:image/png;base64,QUJD",
      "sha256:02e31b6c2ad610670182d18320fef87d7f6b1e711f668eb5b8751c233285c351",
    ],
    [
      "percent-encoded SVG image",
      "data:image/svg+xml,%3Csvg%2F%3E",
      "sha256:18f32d5cd10bb99c98c41a0ddff301d98569028acd506fca256ae17c290bb116",
    ],
    [
      "unencoded SVG data URL (left unhashed by decision)",
      "data:image/svg+xml,<svg/>",
      encodeURIComponent("data:image/svg+xml,<svg/>"),
    ],
  ] as const)("encodes or hashes a native ID with %s", (_label, nativeId, suffix) => {
    const driver = ProviderDriverKind.make("claudeAgent");
    const instance = ProviderInstanceId.make("claude-test");
    const thread = { driver, providerInstanceId: instance, nativeThreadId: nativeId };
    const item = { driver, nativeItemId: nativeId };

    expect(derive.threadFromProviderThread(thread)).toBe(
      "thread:provider:claudeAgent:provider-instance:claude-test:native-thread:" + suffix,
    );
    expect(derive.providerThread(thread)).toBe(
      "provider-thread:provider:claudeAgent:provider-instance:claude-test:native-thread:" + suffix,
    );
    expect(derive.providerTurn({ driver, nativeTurnId: nativeId })).toBe(
      "provider-turn:provider:claudeAgent:native-turn:" + suffix,
    );
    expect(derive.nodeFromProviderItem(item)).toBe(
      "node:provider:claudeAgent:native-item:" + suffix,
    );
    expect(derive.messageFromProviderItem(item)).toBe(
      "message:provider:claudeAgent:native-item:" + suffix,
    );
    expect(derive.turnItemFromProviderItem(item)).toBe(
      "turn-item:provider:claudeAgent:native-item:" + suffix,
    );
  });

  it.effect.each([
    ["ordinary", "req/item:1", "req%2Fitem%3A1"],
    [
      "real OMP session path (>128 units)",
      REAL_OMP_SESSION_PATH,
      encodeURIComponent(REAL_OMP_SESSION_PATH),
    ],
    [
      "inline image",
      "data:image/png;base64,QUJD",
      "sha256:02e31b6c2ad610670182d18320fef87d7f6b1e711f668eb5b8751c233285c351",
    ],
  ] as const)(
    "encodes or hashes allocate.runtimeRequest nativeRequestId with %s",
    ([_label, nativeRequestId, suffix]) =>
      Effect.gen(function* () {
        const allocator = yield* IdAllocatorV2;
        const requestId = yield* allocator.allocate.runtimeRequest({
          driver: ProviderDriverKind.make("acp"),
          nativeRequestId,
        });
        const approvalNodeId = derive.approvalNode({ requestId });
        const approvalTurnItemId = derive.approvalTurnItem({ requestId });

        expect(requestId.startsWith(`runtime-request:provider:acp:native-request:${suffix}:`)).toBe(
          true,
        );
        expect(approvalNodeId).toBe(`node:runtime-request:${encodeURIComponent(requestId)}`);
        expect(approvalTurnItemId).toBe(
          `turn-item:runtime-request:${encodeURIComponent(requestId)}`,
        );
        if (nativeRequestId.includes("QUJD")) {
          expect(requestId).not.toContain("QUJD");
          expect(approvalNodeId).not.toContain("QUJD");
          expect(approvalTurnItemId).not.toContain("QUJD");
        }
      }).pipe(Effect.provide(layer)),
  );
});
