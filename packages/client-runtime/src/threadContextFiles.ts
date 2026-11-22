import {
  type EnvironmentId,
  type ThreadContextFileEntry,
  ThreadContextFilesListError,
  type ThreadContextFilesListResult,
  type ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";
import type { AtomCommand } from "./state/runtime.ts";

export type ThreadContextFilesErrorReason = ThreadContextFilesListError["reason"];

export type ThreadContextFilesState =
  | { readonly kind: "hidden" }
  | { readonly kind: "loading" }
  | { readonly kind: "error"; readonly reason: ThreadContextFilesErrorReason | null }
  | {
      readonly kind: "ready";
      readonly driver: ThreadContextFilesListResult["driver"];
      readonly cwd: string;
      readonly ruleUnknown: boolean;
      readonly unavailableReason?: string;
      readonly truncated: boolean;
      readonly hostEntriesWithheld: boolean;
      readonly files: ReadonlyArray<ThreadContextFileEntry>;
      readonly refreshing: boolean;
    };

const HIDDEN: ThreadContextFilesState = { kind: "hidden" };
const hiddenContextFiles = Atom.make<ThreadContextFilesState>(HIDDEN);
const isThreadContextFilesListError = Schema.is(ThreadContextFilesListError);

function readErrorReason(cause: Cause.Cause<unknown>): ThreadContextFilesErrorReason | null {
  const error = Option.getOrNull(Cause.findErrorOption(cause));
  return isThreadContextFilesListError(error) ? error.reason : null;
}

export function summarizeThreadContextFiles(
  files: ReadonlyArray<
    Pick<ThreadContextFileEntry, "applicability" | "sizeBytes" | "skipped" | "truncated">
  >,
) {
  let expectedCount = 0;
  let conditionalCount = 0;
  let skippedCount = 0;
  let truncatedCount = 0;
  let expectedBytes = 0;
  for (const file of files) {
    if (file.skipped) {
      skippedCount += 1;
    } else if (file.applicability !== "expected") {
      conditionalCount += 1;
    } else {
      expectedCount += 1;
      if (file.sizeBytes !== null) expectedBytes += file.sizeBytes;
    }
    if (file.truncated) truncatedCount += 1;
  }
  return {
    count: files.length,
    expectedCount,
    conditionalCount,
    skippedCount,
    truncatedCount,
    expectedBytes,
  };
}

export function keyedThreadContextFiles<
  T extends { readonly path: string; readonly scope: string },
>(files: ReadonlyArray<T>): ReadonlyArray<{ readonly key: string; readonly file: T }> {
  const seen = new Map<string, number>();
  return files.map((file) => {
    const base = `${file.scope}\0${file.path}`;
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    return { key: count === 1 ? base : `${base}\0${count}`, file };
  });
}

export function createThreadContextFilesAtomFamily<E>(
  command: AtomCommand<
    { readonly environmentId: EnvironmentId; readonly input: { readonly threadId: ThreadId } },
    ThreadContextFilesListResult,
    E
  > & { readonly permissionAtom: (environmentId: EnvironmentId) => Atom.Atom<boolean> },
) {
  const family = Atom.family((key: string) => {
    const [environmentId, threadId] = JSON.parse(key) as [EnvironmentId, ThreadId];
    const permission = command.permissionAtom(environmentId);
    const read = Atom.make((get) =>
      command.run(get.registry, { environmentId, input: { threadId } }),
    );
    return Atom.readable(
      (get): ThreadContextFilesState => {
        if (!get(permission)) return HIDDEN;
        const result = get(read);
        if (result._tag === "Initial" || (result._tag === "Failure" && result.waiting)) {
          return { kind: "loading" };
        }
        if (result._tag === "Failure") {
          return { kind: "error", reason: readErrorReason(result.cause) };
        }
        return {
          kind: "ready",
          driver: result.value.driver,
          cwd: result.value.cwd,
          ruleUnknown: result.value.ruleUnknown,
          ...(result.value.unavailableReason === undefined
            ? {}
            : { unavailableReason: result.value.unavailableReason }),
          truncated: result.value.truncated,
          hostEntriesWithheld: result.value.hostEntriesWithheld,
          files: result.value.files,
          refreshing: result.waiting,
        };
      },
      (refresh) => {
        refresh(read);
      },
    ).pipe(Atom.withLabel("thread-context-files:list"));
  });

  return (target: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId | undefined;
    readonly active: boolean;
    readonly capability: boolean;
  }): Atom.Atom<ThreadContextFilesState> =>
    target.active && target.capability && target.threadId !== undefined
      ? family(JSON.stringify([target.environmentId, target.threadId]))
      : hiddenContextFiles;
}
