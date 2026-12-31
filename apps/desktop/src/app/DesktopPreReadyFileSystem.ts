// @effect-diagnostics nodeBuiltinImport:off -- Effect's Node FileSystem is async, and pre-ready startup must not yield before the Clerk bridge registers its privileged scheme.
import * as ByteSize from "effect/ByteSize";
import * as Option from "effect/Option";
import * as NodeFS from "node:fs";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";

const systemErrorTag = (cause: unknown): PlatformError.SystemErrorTag => {
  switch ((cause as NodeJS.ErrnoException | undefined)?.code) {
    case "EEXIST":
      return "AlreadyExists";
    case "ENOENT":
      return "NotFound";
    case "EACCES":
    case "EPERM":
      return "PermissionDenied";
    default:
      return "Unknown";
  }
};

const syncFs = <A>(method: string, path: string, run: () => A) =>
  Effect.try({
    try: run,
    catch: (cause) =>
      PlatformError.systemError({
        _tag: systemErrorTag(cause),
        module: "FileSystem",
        method,
        pathOrDescriptor: path,
        cause,
      }),
  });

/** @public */
export const make = FileSystem.makeNoop({
  access: (path, options) =>
    syncFs("access", path, () =>
      NodeFS.accessSync(
        path,
        (options?.readable ? NodeFS.constants.R_OK : 0) |
          (options?.writable ? NodeFS.constants.W_OK : 0),
      ),
    ),
  readLink: (path) => syncFs("readLink", path, () => NodeFS.readlinkSync(path)),
  stat: (path) =>
    syncFs("stat", path, (): FileSystem.File.Info => {
      const info = NodeFS.statSync(path, { bigint: true });
      return {
        type: info.isFile() ? "File" : info.isDirectory() ? "Directory" : "Unknown",
        size: ByteSize.bytes(info.size),
        mode: Number(info.mode),
        dev: info.dev,
        ino: Option.some(info.ino),
        mtime: Option.some(info.mtime),
        atime: Option.some(info.atime),
        birthtime: Option.some(info.birthtime),
        nlink: Option.some(info.nlink),
        uid: Option.some(Number(info.uid)),
        gid: Option.some(Number(info.gid)),
        rdev: Option.some(info.rdev),
        blksize: Option.some(ByteSize.bytes(info.blksize)),
        blocks: Option.some(info.blocks),
      };
    }),
  exists: (path) =>
    syncFs("exists", path, () => {
      NodeFS.accessSync(path);
      return true;
    }).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(false),
      ),
    ),
  readFileString: (path) => syncFs("readFileString", path, () => NodeFS.readFileSync(path, "utf8")),
  makeDirectory: (path, options) =>
    syncFs("makeDirectory", path, () => {
      NodeFS.mkdirSync(path, { recursive: options?.recursive ?? false });
    }),
  remove: (path, options) =>
    syncFs("remove", path, () =>
      NodeFS.rmSync(path, {
        recursive: options?.recursive ?? false,
        force: options?.force ?? false,
      }),
    ),
  writeFileString: (path, data, options) =>
    syncFs("writeFileString", path, () =>
      NodeFS.writeFileSync(path, data, { flag: options?.flag ?? "w" }),
    ),
});

export const layer = Layer.succeed(FileSystem.FileSystem, make);
