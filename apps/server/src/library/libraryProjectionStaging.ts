// @effect-diagnostics nodeBuiltinImport:off
// The staging helper is a child process; the FileSystem service cannot anchor a lookup.
import * as NodeChildProcess from "node:child_process";

import { isPortablePathSegment } from "@t3tools/contracts/library";
import * as Schema from "effect/Schema";

import { LIBRARY_STAGING_HELPER_SOURCE } from "./libraryStagingHelper.ts";

/** A link, foreign owner or replaced directory where the staging tree expects its own entry. */
export class UnsafeStagingEntry extends Schema.TaggedError<UnsafeStagingEntry>()(
  "UnsafeStagingEntry",
  { reason: Schema.String },
) {}

export interface StagingLaunch {
  readonly executable: string;
  /** Single-executable hosts cannot evaluate `-e` and dispatch `__library-staging` instead. */
  readonly isExecutable: boolean;
  readonly environment: NodeJS.ProcessEnv;
}

export interface HeldDirectory {
  /** Where the directory was when verified; only used to re-enter it with an identity check. */
  readonly path: string;
  readonly dev: bigint;
  readonly ino: bigint;
}

export interface HeldFile {
  readonly dev: bigint;
  readonly ino: bigint;
}

export interface DirectoryStat {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly mode: number;
}

export type SmallFileReadResult =
  | { readonly status: "missing" }
  | { readonly status: "invalid"; readonly reason: string }
  | { readonly status: "ok"; readonly bytes: Uint8Array };

export interface ExpectedFile {
  readonly size: number;
  readonly sha256: string;
  readonly executable: boolean;
}

type Identity = { readonly dev: bigint; readonly ino: bigint };
type DirectoryIdentity = Identity & { readonly mode: number };
type Listed = Identity & {
  readonly name: string;
  readonly kind: "directory" | "file" | "other";
  readonly mode?: number;
};
type BoundedList = {
  readonly truncated: boolean;
  readonly invalidName?: boolean;
  readonly entries: ReadonlyArray<Listed>;
};
type Created = Identity & {
  readonly kind: "file" | "directory";
  readonly parent: HeldDirectory;
  readonly name: string;
};
type Response = {
  readonly ok: boolean;
  readonly value?: unknown;
  readonly code?: string | null;
  readonly message?: string;
  readonly unsafe?: boolean;
};

const sameEntry = (left: Identity, right: Identity) =>
  left.dev === right.dev && left.ino === right.ino;
const entryKey = (parent: Identity, name: string) => `${parent.dev}:${parent.ino}/${name}`;
const unsafe = (reason: string) => new UnsafeStagingEntry({ reason });

/**
 * Staging for one prepare: every operation names one entry in a directory identified by device
 * and inode. Cleanup checks recorded identities and removes entries without recursive deletion.
 */
export function makeStagingTree(platform: NodeJS.Platform, launch: StagingLaunch) {
  if (platform !== "linux" && platform !== "darwin") return null;
  let helper: NodeChildProcess.ChildProcess | null = null;
  const children = new Map<NodeChildProcess.ChildProcess, Promise<void>>();
  let answer: {
    readonly child: NodeChildProcess.ChildProcess;
    readonly resolve: (value: unknown) => void;
    readonly reject: (cause: unknown) => void;
  } | null = null;
  let queue: Promise<unknown> = Promise.resolve();
  let closing = false;
  let here: Identity | null = null;
  const created = new Map<string, Created>();
  let unpublished: Array<Created> = [];
  let hasRestrictedUnpublishedDir = false;
  const inFlight = new Set<Promise<unknown>>();

  const lost = (child: NodeChildProcess.ChildProcess, cause: unknown) => {
    if (helper === child) {
      helper = null;
      here = null;
    }
    const pending = answer;
    if (pending?.child !== child) return;
    answer = null;
    pending.reject(cause);
  };

  const start = async () => {
    const child = NodeChildProcess.spawn(
      launch.executable,
      launch.isExecutable ? ["__library-staging"] : ["-e", LIBRARY_STAGING_HELPER_SOURCE],
      {
        cwd: "/",
        env: { ...launch.environment, ELECTRON_RUN_AS_NODE: "1" },
        serialization: "advanced",
        stdio: ["ignore", "ignore", "inherit", "ipc"],
      },
    );
    helper = child;
    const started = Promise.withResolvers<void>();
    const exited = Promise.withResolvers<void>();
    children.set(child, exited.promise);
    const finish = () => {
      children.delete(child);
      exited.resolve();
    };
    child.once("spawn", () => started.resolve());
    child.on("error", (cause) => {
      lost(child, cause);
      started.reject(cause);
      if (child.pid === undefined) finish();
    });
    child.once("disconnect", () => lost(child, new Error("Library staging helper disconnected.")));
    child.once("exit", () => {
      lost(child, new Error("Library staging helper exited."));
      finish();
    });
    child.on("message", (message: Response) => {
      const pending = answer;
      if (pending?.child !== child) return;
      answer = null;
      if (message.ok) pending.resolve(message.value);
      else if (message.unsafe) pending.reject(unsafe(message.message ?? "unsafe staging entry"));
      else pending.reject(Object.assign(new Error(message.message), { code: message.code }));
    });
    await started.promise;
    return child;
  };

  const send = async <A>(message: Record<string, unknown>): Promise<A> => {
    const child = helper ?? (await start());
    return new Promise<A>((resolve, reject) => {
      const pending = { child, resolve: resolve as (value: unknown) => void, reject };
      answer = pending;
      const failedSend = (cause: unknown) => {
        if (answer !== pending) return;
        lost(child, cause);
        if (child.connected) child.disconnect();
      };
      try {
        child.send(message, (error) => {
          if (error) failedSend(error);
        });
      } catch (cause) {
        failedSend(cause);
      }
    });
  };

  // The helper's working directory is shared state, so entering a directory and acting in it
  // run as one step that nothing else interleaves with.
  const exclusive = <A>(run: () => Promise<A>) => {
    const result = queue.then(run);
    queue = result.catch(() => undefined);
    return result;
  };

  const at = <A>(directory: HeldDirectory, message: Record<string, unknown>) =>
    exclusive(async () => {
      if (here === null || !sameEntry(here, directory)) {
        here = null;
        await send({ op: "enter", path: directory.path, dev: directory.dev, ino: directory.ino });
        here = directory;
      }
      return send<A>(message);
    });

  /** Public operations finish, ownership records included, before `close` cleans up. */
  const tracked =
    <Args extends Array<unknown>, A>(operation: (...args: Args) => Promise<A>) =>
    (...args: Args): Promise<A> => {
      if (closing) return Promise.reject(new Error("Library staging tree is closed."));
      const running = operation(...args);
      inFlight.add(running);
      void running.then(
        () => inFlight.delete(running),
        () => inFlight.delete(running),
      );
      return running;
    };

  const childPath = (parent: HeldDirectory, name: string) => {
    if (!isPortablePathSegment(name)) throw unsafe(`not a portable entry name: ${name}`);
    return `${parent.path}/${name}`;
  };

  const record = (entry: Created) => {
    created.set(entryKey(entry.parent, entry.name), entry);
    unpublished.push(entry);
  };

  const walk = (path: string) =>
    exclusive(async (): Promise<HeldDirectory> => {
      const found = await send<DirectoryIdentity>({ op: "walk", path });
      return { path, dev: found.dev, ino: found.ino };
    });

  const openExistingWithMode = async (parent: HeldDirectory, name: string) => {
    const path = childPath(parent, name);
    const found = await at<DirectoryIdentity | null>(parent, { op: "openDirectory", name });
    return found === null ? null : { path, dev: found.dev, ino: found.ino, mode: found.mode };
  };

  const openExisting = async (
    parent: HeldDirectory,
    name: string,
  ): Promise<HeldDirectory | null> => {
    const found = await openExistingWithMode(parent, name);
    return found === null ? null : { path: found.path, dev: found.dev, ino: found.ino };
  };

  const discard = async () => {
    const entries = unpublished.splice(0);
    if (hasRestrictedUnpublishedDir) {
      hasRestrictedUnpublishedDir = false;
      // Restore owner rwx top-down on unpublished directories before unlinking entries inside them.
      for (const entry of entries) {
        if (entry.kind !== "directory") continue;
        await at(entry.parent, {
          op: "chmodDirectory",
          name: entry.name,
          dev: entry.dev,
          ino: entry.ino,
          mode: 0o700,
        }).catch(() => undefined);
      }
    }
    for (const entry of entries.toReversed()) {
      await at(entry.parent, {
        op: entry.kind === "file" ? "unlink" : "removeDirectory",
        name: entry.name,
        dev: entry.dev,
        ino: entry.ino,
      }).catch(() => undefined);
    }
  };

  return {
    /** Walks an absolute path entry by entry, refusing links, to a directory this uid owns. */
    openRoot: tracked(walk),

    /** `new` fails if the entry exists and records it as created here; `if-missing` reuses it. */
    makeDirectory: tracked(
      async (
        parent: HeldDirectory,
        name: string,
        mode: "new" | "if-missing",
        permissions: number = 0o755,
        options?: { readonly exactMode?: boolean },
      ): Promise<HeldDirectory> => {
        const path = childPath(parent, name);
        const made = await at<DirectoryIdentity>(parent, {
          op: "makeDirectory",
          name,
          permissions,
          exclusive: mode === "new",
          ...(options?.exactMode ? { exactMode: true } : {}),
        });
        const directory = { path, dev: made.dev, ino: made.ino };
        // An `if-missing` directory is shared with concurrent prepares and is never cleaned up.
        if (mode === "new") {
          record({ kind: "directory", parent, name, ...directory });
          if ((permissions & 0o700) !== 0o700) hasRestrictedUnpublishedDir = true;
        }
        return directory;
      },
    ),

    /** The existing directory entry, or null when nothing is there. Links are unsafe. */
    openExisting: tracked(openExisting),

    /** Returns the verified directory's live device, inode and mode bits. */
    statDirectory: tracked(async (directory: HeldDirectory): Promise<DirectoryStat> =>
      at<DirectoryStat>(directory, {
        op: "statDirectory",
        dev: directory.dev,
        ino: directory.ino,
      }),
    ),

    /** Updates permissions on a verified child directory via its open descriptor. */
    chmodDirectory: tracked(
      async (parent: HeldDirectory, name: string, target: HeldDirectory, mode: number) => {
        childPath(parent, name);
        if ((mode & 0o700) !== 0o700) {
          const mine = created.get(entryKey(parent, name));
          if (mine !== undefined && mine.kind === "directory" && sameEntry(mine, target)) {
            hasRestrictedUnpublishedDir = true;
          }
        }
        await at(parent, {
          op: "chmodDirectory",
          name,
          dev: target.dev,
          ino: target.ino,
          mode,
        });
      },
    ),

    /** Flushes a verified directory's entries and metadata to storage. */
    fsyncDirectory: tracked(async (directory: HeldDirectory) => {
      await at(directory, { op: "fsyncDirectory", dev: directory.dev, ino: directory.ino });
    }),

    /** Flushes a verified regular file via its open descriptor. */
    fsyncFile: tracked(async (parent: HeldDirectory, name: string, target: HeldFile) => {
      childPath(parent, name);
      await at(parent, { op: "fsyncFile", name, dev: target.dev, ino: target.ino });
    }),

    writeFile: tracked(
      async (
        parent: HeldDirectory,
        name: string,
        bytes: Uint8Array,
        mode: number,
        options?: { readonly fsync?: boolean; readonly unpublished?: boolean },
      ): Promise<HeldFile> => {
        childPath(parent, name);
        const made = await at<Identity>(parent, {
          op: "create",
          name,
          bytes,
          mode,
          ...(options?.fsync ? { fsync: true } : {}),
        });
        if (options?.unpublished !== false) {
          record({ kind: "file", parent, name, ...made });
        }
        return { dev: made.dev, ino: made.ino };
      },
    ),

    /** Reads a small verified receipt file (<= 256 bytes, 0400, nlink === 1) without following links. */
    readSmallFile: tracked(
      async (parent: HeldDirectory, name: string): Promise<SmallFileReadResult> => {
        childPath(parent, name);
        return at<SmallFileReadResult>(parent, { op: "readSmallFile", name });
      },
    ),

    /** Unlinks a regular file entry (refusing symlinks and non-files). */
    unlinkFile: tracked(async (parent: HeldDirectory, name: string) => {
      childPath(parent, name);
      return at<boolean>(parent, { op: "unlinkFile", name });
    }),

    /**
     * Renames a finished staging directory to its final name, after which nothing in it is
     * removed by this tree. Resolves false when the target already exists.
     */
    publish: tracked(
      async (
        parent: HeldDirectory,
        from: string,
        to: string,
        options?: { readonly noReplace?: boolean },
      ) => {
        childPath(parent, from);
        childPath(parent, to);
        const renamed = await at<boolean>(parent, {
          op: "rename",
          from,
          to,
          ...(options?.noReplace ? { noReplace: true } : {}),
        });
        if (renamed) {
          unpublished = [];
          hasRestrictedUnpublishedDir = false;
        }
        return renamed;
      },
    ),

    /** Attempts non-recursive cleanup of unpublished entries with matching identities. */
    discard: tracked(discard),

    /**
     * True when the tree holds exactly the expected regular files and no links. With
     * `createdHere`, every entry must also be the very entry this tree created there.
     */
    matches: tracked(
      async (
        directory: HeldDirectory,
        expected: ReadonlyMap<string, ExpectedFile>,
        options: {
          readonly createdHere?: boolean;
          readonly directoryMode?: number;
          readonly fileModes?: { readonly regular: number; readonly executable: number };
          readonly requireSingleLink?: boolean;
          readonly strictDirectories?: boolean;
          readonly maxEntriesPerDirectory?: number;
        } = {},
      ) => {
        let expectedChildren: Map<string, number> | null = null;
        let expectedDirs: Set<string> | null = null;
        if (options.strictDirectories || options.maxEntriesPerDirectory !== undefined) {
          expectedChildren = new Map<string, number>();
          expectedDirs = new Set<string>([""]);
          const seen = new Map<string, Set<string>>();
          const addChild = (dir: string, name: string) => {
            let children = seen.get(dir);
            if (children === undefined) {
              children = new Set<string>();
              seen.set(dir, children);
            }
            children.add(name);
          };
          for (const relative of expected.keys()) {
            const segments = relative.split("/");
            let dir = "";
            for (let index = 0; index < segments.length - 1; index += 1) {
              const segment = segments[index]!;
              addChild(dir, segment);
              dir = dir ? `${dir}/${segment}` : segment;
              expectedDirs.add(dir);
            }
            addChild(dir, segments.at(-1)!);
          }
          for (const [dir, children] of seen) {
            expectedChildren.set(dir, children.size);
          }
        }

        if (options.directoryMode !== undefined) {
          const rootStat = await at<DirectoryStat>(directory, {
            op: "statDirectory",
            dev: directory.dev,
            ino: directory.ino,
          });
          if (rootStat.mode !== options.directoryMode) return false;
        }

        const seenFiles = new Set<string>();
        const seenDirs = new Set<string>();
        const ours = (parent: Identity, entry: Listed) => {
          if (!options.createdHere) return true;
          const mine = created.get(entryKey(parent, entry.name));
          return mine !== undefined && sameEntry(mine, entry);
        };
        const visit = async (current: HeldDirectory, prefix: string): Promise<boolean> => {
          let entries: ReadonlyArray<Listed>;
          if (options.maxEntriesPerDirectory !== undefined) {
            const maxEntries = Math.min(
              options.maxEntriesPerDirectory,
              expectedChildren?.get(prefix) ?? 0,
            );
            const listed = await at<BoundedList>(current, { op: "list", maxEntries });
            if (listed.truncated || listed.invalidName) return false;
            entries = listed.entries;
          } else {
            entries = await at<ReadonlyArray<Listed>>(current, { op: "list" });
          }

          for (const entry of entries) {
            const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
            if (!ours(current, entry)) return false;
            if (entry.kind === "directory") {
              if (seenDirs.has(relative)) return false;
              if (options.strictDirectories && !expectedDirs!.has(relative)) return false;
              if (options.directoryMode !== undefined && entry.mode !== options.directoryMode) {
                return false;
              }
              const next = await openExistingWithMode(current, entry.name);
              if (
                next === null ||
                !sameEntry(next, entry) ||
                (options.directoryMode !== undefined && next.mode !== options.directoryMode) ||
                !(await visit({ path: next.path, dev: next.dev, ino: next.ino }, relative))
              ) {
                return false;
              }
              seenDirs.add(relative);
              continue;
            }
            const want = expected.get(relative);
            if (entry.kind !== "file" || want === undefined || seenFiles.has(relative)) {
              return false;
            }
            const expectedMode =
              options.fileModes === undefined
                ? undefined
                : want.executable
                  ? options.fileModes.executable
                  : options.fileModes.regular;
            if (
              expectedMode !== undefined &&
              entry.mode !== undefined &&
              entry.mode !== expectedMode
            ) {
              return false;
            }
            const read = await at<{ sha256: string; executable: boolean } | null>(current, {
              op: "read",
              name: entry.name,
              dev: entry.dev,
              ino: entry.ino,
              size: want.size,
              ...(expectedMode === undefined ? {} : { expectedMode }),
              ...(options.requireSingleLink ? { requireSingleLink: true } : {}),
            });
            if (
              read === null ||
              read.sha256 !== want.sha256 ||
              read.executable !== want.executable
            ) {
              return false;
            }
            seenFiles.add(relative);
          }
          return true;
        };
        return (
          (await visit(directory, "")) &&
          seenFiles.size === expected.size &&
          (!options.strictDirectories || seenDirs.size === expectedDirs!.size - 1)
        );
      },
    ),

    /** Observes whether the absolute path reaches the verified directory without following links. */
    confirmPath: tracked(async (path: string, directory: HeldDirectory) => {
      if (!sameEntry(await walk(path), directory)) {
        throw unsafe(`path does not resolve to the verified directory: ${path}`);
      }
    }),

    /**
     * Lets operations already started (an interrupted caller's included) finish, removes what
     * was created and not published, then stops the helper and closes everything it held.
     */
    close: async () => {
      closing = true;
      while (inFlight.size > 0) await Promise.allSettled(inFlight);
      await discard();
      for (const child of children.keys()) {
        if (child.connected) child.disconnect();
      }
      await Promise.all(children.values());
    },
  };
}

export type StagingTree = NonNullable<ReturnType<typeof makeStagingTree>>;
