import {
  EnvironmentId,
  ProviderDriverKind,
  ThreadId,
  type ThreadInstructionsReadResult,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { Atom, AtomRegistry } from "effect/reactivity";
import { mFallback } from "gt-i18n";
import { vi } from "vite-plus/test";
import {
  createThreadInstructionsAtomFamily,
  describeThreadInstruction,
  formatThreadInstructionSize,
  summarizeThreadInstructions,
  type ThreadInstructionsState,
} from "./threadInstructions.ts";

const threadId = ThreadId.make("thread");
const environmentId = EnvironmentId.make("environment");
const target = { environmentId, threadId, active: true, capability: true };

const answer = {
  driver: ProviderDriverKind.make("codex"),
  source: "resolved-settings",
  sections: [
    {
      id: "workspace-folders",
      channel: "additional-context",
      conditions: ["workspace-folders"],
      text: "é",
      utf8Bytes: 2,
    },
    {
      id: "devices",
      channel: "additional-context",
      conditions: ["t3-mcp", "enableDeviceSupport", "enableAgentDeviceAccess"],
      text: "Device instructions",
      utf8Bytes: 19,
    },
  ],
} satisfies ThreadInstructionsReadResult;

function settledState(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<ThreadInstructionsState>,
) {
  return AtomRegistry.toStream(registry, atom).pipe(
    Stream.filter((state) => state.kind === "ready" || state.kind === "error"),
    Stream.runHead,
  );
}

const makeRegistry = Effect.acquireRelease(
  Effect.sync(() => AtomRegistry.make()),
  (registry) => Effect.sync(() => registry.dispose()),
);

describe("thread instructions", () => {
  it.effect("keeps the delivery order and totals the reported UTF-8 sizes", () =>
    Effect.gen(function* () {
      const registry = yield* makeRegistry;
      const reply = yield* Deferred.make<ThreadInstructionsReadResult>();
      const run = vi.fn(() => Deferred.await(reply));
      const instructions = createThreadInstructionsAtomFamily({
        label: "read",
        permissionAtom: () => Atom.make(true),
        run,
      });
      const atom = instructions(target);
      expect(instructions({ ...target })).toBe(atom);
      yield* AtomRegistry.mount(registry, atom);
      expect(registry.get(atom)).toEqual({ kind: "loading" });
      expect(run).toHaveBeenCalledExactlyOnceWith(registry, {
        environmentId,
        input: { threadId },
      });
      yield* Deferred.succeed(reply, answer);
      const state = yield* settledState(registry, atom);
      expect(state).toEqual(
        Option.some({
          kind: "ready",
          source: "resolved-settings",
          sections: answer.sections,
        }),
      );
      expect(summarizeThreadInstructions(answer.sections)).toEqual({ count: 2, utf8Bytes: 21 });
      expect(formatThreadInstructionSize(1250, "en", mFallback)).toBe("1.3 KB");
    }),
  );

  it.effect("gates the read and hides an existing answer if permission is revoked", () =>
    Effect.gen(function* () {
      const registry = yield* makeRegistry;
      const allowed = Atom.make(false);
      const run = vi.fn(() => Effect.succeed(answer));
      const instructions = createThreadInstructionsAtomFamily({
        label: "read",
        permissionAtom: () => allowed,
        run,
      });
      const atom = instructions(target);
      expect(registry.get(atom)).toEqual({ kind: "hidden" });
      registry.set(allowed, true);
      expect(registry.get(instructions({ ...target, active: false }))).toEqual({ kind: "hidden" });
      expect(registry.get(instructions({ ...target, threadId: undefined }))).toEqual({
        kind: "hidden",
      });
      expect(registry.get(instructions({ ...target, capability: false }))).toEqual({
        kind: "hidden",
      });
      expect(run).not.toHaveBeenCalled();
      yield* AtomRegistry.mount(registry, atom);
      expect(yield* settledState(registry, atom)).toMatchObject({ value: { kind: "ready" } });
      registry.set(allowed, false);
      expect(registry.get(atom)).toEqual({ kind: "hidden" });
    }),
  );

  it.effect("distinguishes a successful empty answer from a failed read", () =>
    Effect.gen(function* () {
      const registry = yield* makeRegistry;
      const permissionAtom = () => Atom.make(true);
      const empty = createThreadInstructionsAtomFamily({
        label: "read",
        permissionAtom,
        run: () => Effect.succeed({ ...answer, source: "live-mcp-session", sections: [] }),
      });
      const failed = createThreadInstructionsAtomFamily({
        label: "read",
        permissionAtom,
        run: () => Effect.fail("offline"),
      });
      expect(yield* settledState(registry, empty(target))).toEqual(
        Option.some({
          kind: "ready",
          source: "live-mcp-session",
          sections: [],
        }),
      );
      expect(yield* settledState(registry, failed(target))).toEqual(Option.some({ kind: "error" }));
    }),
  );

  it("preserves unknown labels and surfaces the substantive inclusion reason", () => {
    expect(
      describeThreadInstruction({
        id: "constructor",
        channel: "future-channel",
        conditions: ["t3-mcp", "future-condition"],
        utf8Bytes: 2,
      }),
    ).toEqual({
      name: "constructor",
      channel: "future-channel",
      reasons: ["T3 tools are available", "future-condition"],
      primaryReason: "future-condition",
      size: "2 B",
    });
    expect(describeThreadInstruction(answer.sections[1]!).primaryReason).toBe("Device hub is on");
  });
});
