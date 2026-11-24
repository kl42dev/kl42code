import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import { derive } from "./IdAllocator.ts";

describe("provider-derived IDs", () => {
  it.each([
    ["ordinary", "thread/item:1", "thread%2Fitem%3A1"],
    ["128 units", "x".repeat(128), "x".repeat(128)],
    [
      "over 128 units",
      "x".repeat(129),
      "sha256:0ec9eb33e74510bcdd1f2ea55206e82f21649c5c2becbf2b433eb475b34c01bd",
    ],
    [
      "inline image",
      "data:image/png;base64,QUJD",
      "sha256:02e31b6c2ad610670182d18320fef87d7f6b1e711f668eb5b8751c233285c351",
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
});
