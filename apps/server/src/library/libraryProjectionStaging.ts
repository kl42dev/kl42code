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

export interface ExpectedFile {
  readonly size: number;
  readonly sha256: string;
  readonly executable: boolean;
}

type Identity = { readonly dev: bigint; readonly ino: bigint };
type Listed = Identity & { readonly name: string; readonly kind: "directory" | "file" | "other" };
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
 * and inode. It records what it created; `close` removes the unpublished entries, never
 * recursively and never one that was replaced. Linux and Darwin only.
 */
export function makeStagingTree(platform: NodeJS.Platform, launch: StagingLaunch) {
  if (platform !== "linux" && platform !== "darwin") return null;
  let helper: NodeChildProcess.ChildProcess | null = null;
  let exited = Promise.resolve();
  let answer: { resolve: (value: unknown) => void; reject: (cause: unknown) => void } | null = null;
  let queue: Promise<unknown> = Promise.resolve();
  let closing = false;
  let here: Identity | null = null;
  const created = new Map<string, Created>();
  let unpublished: Array<Created> = [];
  const inFlight = new Set<Promise<unknown>>();

  const start = () => {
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
    // "close" does not follow a disconnect; a child that never spawned emits only "error".
    exited = new Promise((resolve) => {
      child.once("exit", () => resolve());
      child.once("error", () => resolve());
    });
    const lost = (cause: unknown) => {
      if (helper === child) helper = null;
      here = null;
      answer?.reject(cause);
      answer = null;
    };
    child.once("error", lost);
    child.once("exit", () => lost(new Error("Library staging helper exited.")));
    child.on("message", (message: Response) => {
      const pending = answer;
      answer = null;
      if (message.ok) pending?.resolve(message.value);
      else if (message.unsafe) pending?.reject(unsafe(message.message ?? "unsafe staging entry"));
      else pending?.reject(Object.assign(new Error(message.message), { code: message.code }));
    });
    return child;
  };

  const send = <A>(message: Record<string, unknown>) =>
    new Promise<A>((resolve, reject) => {
      helper ??= start();
      answer = { resolve: resolve as (value: unknown) => void, reject };
      helper.send(message);
    });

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
      here = null;
      const reached = await send<Identity>({ op: "walk", path });
      here = reached;
      return { path, ...reached };
    });

  const openExisting = async (parent: HeldDirectory, name: string) => {
    const path = childPath(parent, name);
    const found = await at<Identity | null>(parent, { op: "openDirectory", name });
    return found === null ? null : { path, ...found };
  };

  const discard = async () => {
    for (const entry of unpublished.splice(0).toReversed()) {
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
        permissions = 0o755,
      ): Promise<HeldDirectory> => {
        const path = childPath(parent, name);
        const made = await at<Identity>(parent, {
          op: "makeDirectory",
          name,
          permissions,
          exclusive: mode === "new",
        });
        const directory = { path, dev: made.dev, ino: made.ino };
        // An `if-missing` directory is shared with concurrent prepares and is never cleaned up.
        if (mode === "new") record({ kind: "directory", parent, name, ...directory });
        return directory;
      },
    ),

    /** The existing directory entry, or null when nothing is there. Links are unsafe. */
    openExisting: tracked(openExisting),

    writeFile: tracked(
      async (parent: HeldDirectory, name: string, bytes: Uint8Array, mode: number) => {
        childPath(parent, name);
        const made = await at<Identity>(parent, { op: "create", name, bytes, mode });
        record({ kind: "file", parent, name, ...made });
      },
    ),

    /**
     * Renames a finished staging directory to its final name, after which nothing in it is
     * removed by this tree. Resolves false when the target already exists.
     */
    publish: tracked(async (parent: HeldDirectory, from: string, to: string) => {
      childPath(parent, from);
      childPath(parent, to);
      const renamed = await at<boolean>(parent, { op: "rename", from, to });
      if (renamed) unpublished = [];
      return renamed;
    }),

    /** Removes the unpublished entries this tree created; anything else stays in place. */
    discard: tracked(discard),

    /**
     * True when the tree holds exactly the expected regular files and no links. With
     * `createdHere`, every entry must also be the very entry this tree created there.
     */
    matches: tracked(
      async (
        directory: HeldDirectory,
        expected: ReadonlyMap<string, ExpectedFile>,
        options: { readonly createdHere?: boolean } = {},
      ) => {
        let found = 0;
        const ours = (parent: Identity, entry: Listed) => {
          if (!options.createdHere) return true;
          const mine = created.get(entryKey(parent, entry.name));
          return mine !== undefined && sameEntry(mine, entry);
        };
        const visit = async (current: HeldDirectory, prefix: string): Promise<boolean> => {
          for (const entry of await at<ReadonlyArray<Listed>>(current, { op: "list" })) {
            const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
            if (!ours(current, entry)) return false;
            if (entry.kind === "directory") {
              const next = await openExisting(current, entry.name);
              if (next === null || !sameEntry(next, entry) || !(await visit(next, relative))) {
                return false;
              }
              continue;
            }
            const want = expected.get(relative);
            if (entry.kind !== "file" || want === undefined) return false;
            const read = await at<{ sha256: string; executable: boolean } | null>(current, {
              op: "read",
              name: entry.name,
              dev: entry.dev,
              ino: entry.ino,
              size: want.size,
            });
            if (
              read === null ||
              read.sha256 !== want.sha256 ||
              read.executable !== want.executable
            ) {
              return false;
            }
            found += 1;
          }
          return true;
        };
        return (await visit(directory, "")) && found === expected.size;
      },
    ),

    /** The absolute path reaches the directory now, entry by entry, without following links. */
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
      helper?.disconnect();
      helper = null;
      await exited;
    },
  };
}

export type StagingTree = NonNullable<ReturnType<typeof makeStagingTree>>;
