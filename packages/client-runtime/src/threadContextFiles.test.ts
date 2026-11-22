import {
  EnvironmentId,
  ProviderDriverKind,
  ThreadContextFilesListError,
  type ThreadContextFilesListResult,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { Atom, AtomRegistry } from "effect/reactivity";
import { vi } from "vite-plus/test";
import {
  createThreadContextFilesAtomFamily,
  keyedThreadContextFiles,
  summarizeThreadContextFiles,
  type ThreadContextFilesState,
} from "./threadContextFiles.ts";

const threadId = ThreadId.make("thread");
const environmentId = EnvironmentId.make("environment");
const target = { environmentId, threadId, active: true, capability: true };

const answer = {
  driver: ProviderDriverKind.make("codex"),
  cwd: "/repo/sub",
  ruleUnknown: true,
  truncated: false,
  hostEntriesWithheld: false,
  files: [
    {
      path: "~/.codex/AGENTS.md",
      applicability: "conditional",
      scope: "user",
      sizeBytes: 120,
      truncated: false,
      skipped: false,
      ruleUnknown: true,
    },
    {
      path: "/repo/AGENTS.md",
      applicability: "expected",
      scope: "ancestor",
      sizeBytes: 240,
      truncated: true,
      skipped: false,
      ruleUnknown: true,
    },
    {
      path: "/repo/sub/AGENTS.md",
      applicability: "expected",
      scope: "cwd",
      sizeBytes: 2_000_000,
      truncated: false,
      skipped: true,
      skipReason: "too-large",
      ruleUnknown: true,
    },
  ],
} satisfies ThreadContextFilesListResult;

function settledState(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<ThreadContextFilesState>,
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

describe("thread context files", () => {
  it.effect("loads on demand, preserves order, and summarizes file counts and bytes", () =>
    Effect.gen(function* () {
      const registry = yield* makeRegistry;
      const reply = yield* Deferred.make<ThreadContextFilesListResult>();
      const run = vi.fn(() => Deferred.await(reply));
      const contextFiles = createThreadContextFilesAtomFamily({
        label: "list",
        permissionAtom: () => Atom.make(true),
        run,
      });
      const atom = contextFiles(target);
      expect(contextFiles({ ...target })).toBe(atom);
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
          driver: answer.driver,
          cwd: answer.cwd,
          ruleUnknown: true,
          truncated: false,
          hostEntriesWithheld: false,
          files: answer.files,
          refreshing: false,
        }),
      );
      expect(
        summarizeThreadContextFiles([
          ...answer.files,
          { ...answer.files[0]!, applicability: "future-applicability" },
        ]),
      ).toEqual({
        count: 4,
        expectedCount: 1,
        conditionalCount: 2,
        skippedCount: 1,
        truncatedCount: 1,
        expectedBytes: 240,
      });
    }),
  );

  it.effect("gates reads on active, capability, threadId, and permission", () =>
    Effect.gen(function* () {
      const registry = yield* makeRegistry;
      const allowed = Atom.make(false);
      const run = vi.fn(() => Effect.succeed(answer));
      const contextFiles = createThreadContextFilesAtomFamily({
        label: "list",
        permissionAtom: () => allowed,
        run,
      });
      const atom = contextFiles(target);
      expect(registry.get(atom)).toEqual({ kind: "hidden" });
      registry.refresh(atom);
      registry.set(allowed, true);
      expect(registry.get(contextFiles({ ...target, active: false }))).toEqual({ kind: "hidden" });
      expect(registry.get(contextFiles({ ...target, threadId: undefined }))).toEqual({
        kind: "hidden",
      });
      expect(registry.get(contextFiles({ ...target, capability: false }))).toEqual({
        kind: "hidden",
      });
      expect(run).not.toHaveBeenCalled();
      yield* AtomRegistry.mount(registry, atom);
      expect(yield* settledState(registry, atom)).toMatchObject({ value: { kind: "ready" } });
      registry.set(allowed, false);
      expect(registry.get(atom)).toEqual({ kind: "hidden" });
    }),
  );

  it.effect("distinguishes a blocked inventory from typed and generic errors", () =>
    Effect.gen(function* () {
      const registry = yield* makeRegistry;
      const permissionAtom = () => Atom.make(true);
      const blocked = createThreadContextFilesAtomFamily({
        label: "list",
        permissionAtom,
        run: () =>
          Effect.succeed({
            driver: ProviderDriverKind.make("pi"),
            cwd: "/repo",
            ruleUnknown: true,
            unavailableReason: "blocked",
            truncated: false,
            hostEntriesWithheld: false,
            files: [],
          }),
      });
      const failedGeneric = createThreadContextFilesAtomFamily({
        label: "list",
        permissionAtom,
        run: () => Effect.fail("offline"),
      });
      expect(yield* settledState(registry, blocked(target))).toEqual(
        Option.some({
          kind: "ready",
          driver: ProviderDriverKind.make("pi"),
          cwd: "/repo",
          ruleUnknown: true,
          unavailableReason: "blocked",
          truncated: false,
          hostEntriesWithheld: false,
          files: [],
          refreshing: false,
        }),
      );
      expect(yield* settledState(registry, failedGeneric(target))).toEqual(
        Option.some({ kind: "error", reason: null }),
      );
      for (const reason of ["thread", "provider", "workspace"] as const) {
        const failedTyped = createThreadContextFilesAtomFamily({
          label: "list",
          permissionAtom,
          run: () => Effect.fail(new ThreadContextFilesListError({ threadId, reason })),
        });
        expect(yield* settledState(registry, failedTyped(target))).toEqual(
          Option.some({ kind: "error", reason }),
        );
      }
    }),
  );

  it.effect("retries after failure and refreshes a loaded answer on demand", () =>
    Effect.gen(function* () {
      const registry = yield* makeRegistry;
      const first = yield* Deferred.make<
        ThreadContextFilesListResult,
        ThreadContextFilesListError
      >();
      const second = yield* Deferred.make<
        ThreadContextFilesListResult,
        ThreadContextFilesListError
      >();
      const third = yield* Deferred.make<
        ThreadContextFilesListResult,
        ThreadContextFilesListError
      >();
      const replies = [first, second, third];
      const run = vi.fn(() => Deferred.await(replies.shift()!));
      const contextFiles = createThreadContextFilesAtomFamily({
        label: "list",
        permissionAtom: () => Atom.make(true),
        run,
      });
      const atom = contextFiles(target);
      yield* AtomRegistry.mount(registry, atom);
      expect(registry.get(atom)).toEqual({ kind: "loading" });

      yield* Deferred.fail(
        first,
        new ThreadContextFilesListError({ threadId, reason: "workspace" }),
      );
      expect(yield* settledState(registry, atom)).toEqual(
        Option.some({ kind: "error", reason: "workspace" }),
      );

      registry.refresh(atom);
      expect(registry.get(atom)).toEqual({ kind: "loading" });
      yield* Deferred.succeed(second, answer);
      expect(yield* settledState(registry, atom)).toMatchObject({
        value: { kind: "ready", refreshing: false, files: answer.files },
      });

      registry.refresh(atom);
      expect(registry.get(atom)).toMatchObject({ kind: "ready", refreshing: true });
      const updated = { ...answer, truncated: true, files: [answer.files[0]!] };
      yield* Deferred.succeed(third, updated);
      expect(yield* settledState(registry, atom)).toMatchObject({
        value: { kind: "ready", refreshing: false, truncated: true, files: updated.files },
      });
      expect(run).toHaveBeenCalledTimes(3);
    }),
  );

  it("generates unique keys for duplicate scope and path combinations", () => {
    const keys = keyedThreadContextFiles([
      { scope: "cwd", path: "/repo/AGENTS.md" },
      { scope: "ancestor", path: "/repo/AGENTS.md" },
      { scope: "cwd", path: "/repo/AGENTS.md" },
    ]).map((entry) => entry.key);
    expect(new Set(keys).size).toBe(3);
  });
});
