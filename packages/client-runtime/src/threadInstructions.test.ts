import {
  EnvironmentId,
  ProviderDriverKind,
  ThreadId,
  ThreadInstructionsReadError,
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
  describeThreadInstructionsError,
  describeThreadInstructionsSource,
  formatThreadInstructionSize,
  keyedThreadInstructions,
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
    Stream.filter(
      (state) => (state.kind === "ready" && !state.refreshing) || state.kind === "error",
    ),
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
          refreshing: false,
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
      registry.refresh(atom);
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

  it.effect(
    "distinguishes a successful empty answer from a failed read and preserves error reasons",
    () =>
      Effect.gen(function* () {
        const registry = yield* makeRegistry;
        const permissionAtom = () => Atom.make(true);
        const empty = createThreadInstructionsAtomFamily({
          label: "read",
          permissionAtom,
          run: () => Effect.succeed({ ...answer, source: "live-mcp-session", sections: [] }),
        });
        const failedGeneric = createThreadInstructionsAtomFamily({
          label: "read",
          permissionAtom,
          run: () => Effect.fail("offline"),
        });
        expect(yield* settledState(registry, empty(target))).toEqual(
          Option.some({
            kind: "ready",
            source: "live-mcp-session",
            sections: [],
            refreshing: false,
          }),
        );
        expect(yield* settledState(registry, failedGeneric(target))).toEqual(
          Option.some({ kind: "error", reason: null }),
        );
        for (const reason of ["thread", "provider", "workspace"] as const) {
          const failedTyped = createThreadInstructionsAtomFamily({
            label: "read",
            permissionAtom,
            run: () => Effect.fail(new ThreadInstructionsReadError({ threadId, reason })),
          });
          expect(yield* settledState(registry, failedTyped(target))).toEqual(
            Option.some({ kind: "error", reason }),
          );
        }
      }),
  );

  it.effect("retries after a failed read and refreshes a loaded answer on demand", () =>
    Effect.gen(function* () {
      const registry = yield* makeRegistry;
      const first = yield* Deferred.make<
        ThreadInstructionsReadResult,
        ThreadInstructionsReadError
      >();
      const second = yield* Deferred.make<
        ThreadInstructionsReadResult,
        ThreadInstructionsReadError
      >();
      const third = yield* Deferred.make<
        ThreadInstructionsReadResult,
        ThreadInstructionsReadError
      >();
      const replies = [first, second, third];
      const run = vi.fn(() => Deferred.await(replies.shift()!));
      const instructions = createThreadInstructionsAtomFamily({
        label: "read",
        permissionAtom: () => Atom.make(true),
        run,
      });
      const atom = instructions(target);
      yield* AtomRegistry.mount(registry, atom);
      expect(registry.get(atom)).toEqual({ kind: "loading" });

      yield* Deferred.fail(
        first,
        new ThreadInstructionsReadError({ threadId, reason: "provider" }),
      );
      expect(yield* settledState(registry, atom)).toEqual(
        Option.some({ kind: "error", reason: "provider" }),
      );

      registry.refresh(atom);
      expect(registry.get(atom)).toEqual({ kind: "loading" });
      yield* Deferred.succeed(second, answer);
      expect(yield* settledState(registry, atom)).toEqual(
        Option.some({
          kind: "ready",
          source: "resolved-settings",
          sections: answer.sections,
          refreshing: false,
        }),
      );

      registry.refresh(atom);
      expect(registry.get(atom)).toEqual({
        kind: "ready",
        source: "resolved-settings",
        sections: answer.sections,
        refreshing: true,
      });
      const updated = { ...answer, source: "live-mcp-session", sections: [answer.sections[0]!] };
      yield* Deferred.succeed(third, updated);
      expect(yield* settledState(registry, atom)).toEqual(
        Option.some({
          kind: "ready",
          source: "live-mcp-session",
          sections: updated.sections,
          refreshing: false,
        }),
      );
      expect(run).toHaveBeenCalledTimes(3);
    }),
  );

  it("maps known sources and error reasons and omits unknown sources", () => {
    expect(describeThreadInstructionsSource("live-mcp-session")).toBe(
      "Based on the running session.",
    );
    expect(describeThreadInstructionsSource("resolved-settings")).toBe(
      "Based on settings for the next session.",
    );
    expect(describeThreadInstructionsSource("future-source")).toBeNull();
    expect(describeThreadInstructionsSource("constructor")).toBeNull();

    expect(describeThreadInstructionsError("thread")).toBe("This thread is not available.");
    expect(describeThreadInstructionsError("provider")).toBe(
      "This thread's provider is not available.",
    );
    expect(describeThreadInstructionsError("workspace")).toBe(
      "This thread's workspace is not available.",
    );
    expect(describeThreadInstructionsError(null)).toBe("Could not read T3 instructions.");
  });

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
    const keys = keyedThreadInstructions([
      { id: "dup", channel: "a" },
      { id: "dup", channel: "b" },
      { id: "dup", channel: "a" },
    ]).map((entry) => entry.key);
    expect(new Set(keys).size).toBe(3);
  });
});
