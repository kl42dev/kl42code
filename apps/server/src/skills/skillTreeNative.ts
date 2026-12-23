// @effect-diagnostics-next-line nodeBuiltinImport:off -- Unique ffi-rs handle for each operation.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Use the host's POSIX flag values.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodeUtil from "node:util";

import * as Schema from "effect/Schema";
import type { DataType, FieldType } from "ffi-rs";

import type { SkillTreeIdentity } from "./skillIdentity.ts";

export class SkillTreeNativeError extends Schema.TaggedError<
  SkillTreeNativeError,
  { readonly brand: unique symbol }
>()("SkillTreeNativeError", {
  call: Schema.String,
  reason: Schema.Literals([
    "unsupported",
    "missing",
    "exists",
    "changed",
    "cross-device",
    "invalid-name",
    "busy",
    "io",
  ]),
  code: Schema.optional(Schema.String),
}) {
  override get message(): string {
    return `Skill tree native call ${this.call} failed (${this.code ?? this.reason}).`;
  }
}
export const isSkillTreeNativeError = Schema.is(SkillTreeNativeError);

function systemFailure(call: string, errno: number) {
  const codes = NodeOS.constants.errno;
  const code =
    errno === codes.ESTALE
      ? "ESTALE"
      : errno === codes.ENOTSUP
        ? "ENOTSUP"
        : errno === codes.EOPNOTSUPP
          ? "EOPNOTSUPP"
          : NodeUtil.getSystemErrorName(-errno);
  switch (code) {
    case "ENOENT":
      return new SkillTreeNativeError({ call, code, reason: "missing" });
    case "EEXIST":
    case "ENOTEMPTY":
      return new SkillTreeNativeError({ call, code, reason: "exists" });
    case "ELOOP":
    case "ENOTDIR":
    case "EISDIR":
    case "ESTALE":
      return new SkillTreeNativeError({ call, code, reason: "changed" });
    case "EXDEV":
      return new SkillTreeNativeError({ call, code, reason: "cross-device" });
    case "ENOSYS":
    case "ENOTSUP":
    case "EOPNOTSUPP":
      return new SkillTreeNativeError({ call, code, reason: "unsupported" });
    case "EAGAIN":
    case "EWOULDBLOCK":
      return new SkillTreeNativeError({ call, code, reason: "busy" });
    default:
      return new SkillTreeNativeError({ call, code, reason: "io" });
  }
}

const requireForFfi = NodeModule.createRequire(import.meta.url);
const loadFfi = () => requireForFfi("ffi-rs") as typeof import("ffi-rs");
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function decodeName(bytes: Uint8Array, call: string) {
  try {
    return utf8.decode(bytes);
  } catch {
    throw new SkillTreeNativeError({ call, reason: "invalid-name" });
  }
}

function leaf(name: string) {
  if (
    name === "" ||
    name === "." ||
    name === ".." ||
    name.includes("/") ||
    name.includes("\0") ||
    Buffer.from(name).toString() !== name
  ) {
    throw new SkillTreeNativeError({ call: "name", reason: "invalid-name" });
  }
  return name;
}

export type SkillTreeStat = SkillTreeIdentity & {
  readonly kind: "directory" | "file" | "link" | "special";
  readonly mode: number;
  readonly nlink: number;
  readonly size: bigint;
  readonly mtime: bigint;
  readonly ctime: bigint;
};

const STATX_BASIC_STATS = 0x7ff;
const STATX_BTIME = 0x800;

export function decodeSkillTreeStat(raw: Buffer, darwin: boolean): SkillTreeStat {
  const mode = raw.readUInt16LE(darwin ? 4 : 28);
  const format = mode & 0o170000;
  const major = darwin ? 0n : BigInt(raw.readUInt32LE(136));
  const minor = darwin ? 0n : BigInt(raw.readUInt32LE(140));
  const timestamp = (offset: number) =>
    raw.readBigInt64LE(offset) * 1_000_000_000n +
    (darwin ? raw.readBigInt64LE(offset + 8) : BigInt(raw.readUInt32LE(offset + 8)));
  const birthtimeNs =
    darwin || (raw.readUInt32LE(0) & STATX_BTIME) !== 0 ? timestamp(80) : undefined;
  return {
    ...(birthtimeNs === undefined || (darwin && birthtimeNs === 0n) ? {} : { birthtimeNs }),
    kind:
      format === 0o040000
        ? "directory"
        : format === 0o100000
          ? "file"
          : format === 0o120000
            ? "link"
            : "special",
    dev: darwin
      ? BigInt(raw.readInt32LE(0))
      : ((major & 0xfffn) << 8n) |
        ((major & ~0xfffn) << 32n) |
        (minor & 0xffn) |
        ((minor & ~0xffn) << 12n),
    ino: raw.readBigUInt64LE(darwin ? 8 : 32),
    mode: mode & 0o7777,
    nlink: darwin ? raw.readUInt16LE(6) : raw.readUInt32LE(16),
    size: raw.readBigInt64LE(darwin ? 96 : 40),
    mtime: timestamp(darwin ? 48 : 112),
    ctime: timestamp(darwin ? 64 : 96),
  };
}

export function openSkillTreeNative(
  platform: NodeJS.Platform,
  architecture: NodeJS.Architecture,
  loadAddon = loadFfi,
) {
  const darwin = platform === "darwin";
  if ((!darwin && platform !== "linux") || (architecture !== "arm64" && architecture !== "x64")) {
    throw new SkillTreeNativeError({ call: "load", reason: "unsupported" });
  }
  const library = `t3-skill-tree-${NodeCrypto.randomUUID()}`;
  let ffi: typeof import("ffi-rs");
  try {
    ffi = loadAddon();
    ffi.open({ library, path: darwin ? "/usr/lib/libSystem.B.dylib" : "libc.so.6" });
  } catch {
    throw new SkillTreeNativeError({ call: "load", reason: "unsupported" });
  }
  const { I32, I64, String, U8Array } = ffi.DataType;
  const call = (
    funcName: string,
    paramsType: FieldType[],
    paramsValue: unknown[],
    retType: DataType.I32 | DataType.I64 = I32,
  ) => {
    let result: { value: number; errnoCode: number };
    try {
      result = ffi.load<DataType.I32 | DataType.I64, true, false>({
        library,
        funcName,
        retType,
        paramsType,
        paramsValue,
        errno: true,
      });
    } catch {
      throw new SkillTreeNativeError({ call: funcName, reason: "unsupported" });
    }
    if (result.value >= 0) return result.value;
    if (result.errnoCode > 0) throw systemFailure(funcName, result.errnoCode);
    throw new SkillTreeNativeError({ call: funcName, reason: "io" });
  };

  const atCwd = darwin ? -2 : -100;
  const { O_NOFOLLOW, O_DIRECTORY, O_NONBLOCK, O_NOCTTY, O_CREAT, O_EXCL, O_WRONLY } =
    NodeFS.constants;
  const cloexec = darwin ? 0x1000000 : 0x80000;
  const openFileFlags = O_NOFOLLOW | cloexec | O_NONBLOCK | O_NOCTTY;
  const openDirectory = (fd: number, name: string) =>
    call("openat", [I32, String, I32], [fd, name, O_NOFOLLOW | cloexec | O_DIRECTORY]);
  const close = (fd: number) => {
    call("close", [I32], [fd]);
  };
  const fileSystem = (fd: number) => {
    const raw = Buffer.alloc(darwin ? 4096 : 256);
    call(
      darwin && architecture === "x64" ? "fstatfs$INODE64" : "fstatfs",
      [I32, U8Array],
      [fd, raw],
    );
    return raw;
  };
  const field = (raw: Buffer, offset: number, size: number) =>
    raw
      .subarray(offset, offset + size)
      .toString()
      .split("\0")[0]!;
  const restricted = (operation: string) => {
    throw new SkillTreeNativeError({ call: operation, reason: "io", code: "EPERM" });
  };
  const readMaskField = (path: string) => {
    try {
      const fields = NodeFS.readFileSync(path, "utf8").split(/^Umask:/m);
      return fields.length === 2 ? fields[1]! : "";
    } catch (cause) {
      const { errno, code } = cause as NodeJS.ErrnoException;
      if (errno !== undefined && errno < 0) throw systemFailure("read-umask", -errno);
      throw new SkillTreeNativeError({ call: "read-umask", reason: "io", code });
    }
  };
  const stat = (fd: number, name?: string) => {
    const raw = Buffer.alloc(256);
    if (darwin) {
      const suffix = architecture === "x64" ? "$INODE64" : "";
      if (name === undefined) call(`fstat${suffix}`, [I32, U8Array], [fd, raw]);
      else call(`fstatat${suffix}`, [I32, String, U8Array, I32], [fd, name, raw, 0x20]);
    } else {
      const flags = name === undefined ? 0x1000 : 0x900;
      call(
        "statx",
        [I32, String, I32, I32, U8Array],
        [fd, name ?? "", flags, STATX_BASIC_STATS | STATX_BTIME, raw],
      );
      if ((raw.readUInt32LE(0) & STATX_BASIC_STATS) !== STATX_BASIC_STATS) {
        throw new SkillTreeNativeError({ call: "statx", reason: "unsupported" });
      }
    }
    return decodeSkillTreeStat(raw, darwin);
  };

  const checkAcl = (fd: number) => {
    if (darwin) {
      // ATTR_CMN_FLAGS followed by the extended-security attrreference (length at offset 12).
      const request = Buffer.alloc(24);
      request.writeUInt16LE(5);
      request.writeUInt32LE(0x440000, 4);
      const result = Buffer.alloc(16);
      call(
        "fgetattrlist",
        [I32, U8Array, U8Array, I64, I32],
        [fd, request, result, result.length, 0],
      );
      if (
        result.readUInt32LE(0) !== 16 ||
        result.readUInt32LE(12) !== 0 ||
        result.readUInt32LE(4) !== 0
      )
        restricted("flags-or-acl");
    } else {
      const attrs = Buffer.alloc(65536);
      const size = call("flistxattr", [I32, U8Array, I64], [fd, attrs, attrs.length], I64);
      if (
        attrs
          .subarray(0, size)
          .toString()
          .split("\0")
          .some((x) => x.startsWith("system.posix_acl_"))
      )
        restricted("acl");
    }
  };
  function* names(fd: number, options?: { readonly asciiOnly: true }) {
    // A separate open file description keeps enumeration from consuming the held fd's offset.
    const cursor = openDirectory(fd, ".");
    try {
      const raw = Buffer.alloc(8192);
      const position = Buffer.alloc(8);
      const nameOffset = darwin ? 21 : 19;
      for (;;) {
        const size = darwin
          ? call(
              "__getdirentries64",
              [I32, U8Array, I64, U8Array],
              [cursor, raw, raw.length, position],
              I64,
            )
          : call(
              "syscall",
              [I64, I32, U8Array, I32],
              [architecture === "arm64" ? 61 : 217, cursor, raw, raw.length],
              I64,
            );
        if (size === 0) return;
        const bytes = raw.subarray(0, size);
        for (let offset = 0; offset < size;) {
          const start = offset + nameOffset;
          if (start >= size) throw new SkillTreeNativeError({ call: "readdir", reason: "io" });
          const end = offset + bytes.readUInt16LE(offset + 16);
          const nul = bytes.indexOf(0, start);
          if (end > size || nul < start || nul >= end) {
            throw new SkillTreeNativeError({ call: "readdir", reason: "io" });
          }
          const entry = bytes.subarray(start, nul);
          offset = end;
          if (options?.asciiOnly && entry.some((byte) => byte > 127)) continue;
          const name = decodeName(entry, "readdir");
          if (name !== "." && name !== "..") yield leaf(name);
        }
      }
    } finally {
      close(cursor);
    }
  }

  return {
    [Symbol.dispose]: () => ffi.close(library),
    native: {
      openRoot: (absolutePath: string) => {
        if (!absolutePath.startsWith("/") || absolutePath.includes("\0")) {
          throw new SkillTreeNativeError({ call: "openat", reason: "invalid-name" });
        }
        return openDirectory(atCwd, absolutePath);
      },
      openDirectory: (fd: number, name: string) => openDirectory(fd, leaf(name)),
      openFile: (fd: number, name: string) =>
        call("openat", [I32, String, I32], [fd, leaf(name), openFileFlags]),
      create: (fd: number, name: string, mode: number) =>
        // Darwin arm64 passes openat's optional mode on the stack. The syscall has a fixed signature.
        call(
          darwin ? "__openat" : "openat",
          [I32, String, I32, I32],
          [fd, leaf(name), openFileFlags | O_CREAT | O_EXCL | O_WRONLY, mode],
        ),
      mkdir: (fd: number, name: string, mode = 0o700) => {
        call("mkdirat", [I32, String, I32], [fd, leaf(name), mode]);
      },
      link: (from: number, source: string, to: number, target: string) => {
        call("linkat", [I32, String, I32, String, I32], [from, leaf(source), to, leaf(target), 0]);
      },
      isLocalStoreVolume: (fd: number) => {
        const raw = fileSystem(fd);
        if (darwin) {
          const local = (raw.readUInt32LE(64) & 0x1000) !== 0;
          const type = raw.subarray(72, 88).toString("ascii").split("\0")[0];
          return local && type === "apfs";
        }
        return [
          0xef53, 0x58465342, 0x9123683e, 0x2fc12fc1, 0xf2f52010, 0x01021994, 0x794c7630,
        ].includes(raw.readUInt32LE(0));
      },
      storeMount: (fd: number) => {
        if (darwin) {
          const raw = fileSystem(fd);
          return {
            id: raw.readBigUInt64LE(48) + "/" + field(raw, 88, 1024),
            device: field(raw, 1112, 1024),
            driver: field(raw, 72, 16),
            writableLocal: (raw.readUInt32LE(64) & 0x1001) === 0x1000,
          };
        }
        const raw = Buffer.alloc(256);
        call("statx", [I32, String, I32, I32, U8Array], [fd, "", 0x1000, 0x1000, raw]);
        if (!(raw.readUInt32LE(0) & 0x1000))
          throw new SkillTreeNativeError({ call: "statx", reason: "unsupported" });
        return {
          id: raw.readBigUInt64LE(144).toString(),
          device: raw.readUInt32LE(136) + ":" + raw.readUInt32LE(140),
          magic: fileSystem(fd).readUInt32LE(0),
        };
      },
      darwinMountPoints: () => {
        const api = architecture === "x64" ? "getfsstat$INODE64" : "getfsstat";
        const capacity = call(api, [I64, I32, I32], [0, 0, 2]) + 1;
        const bytes = Buffer.alloc(capacity * 2168);
        const count = call(api, [U8Array, I32, I32], [bytes, bytes.length, 2]);
        if (count >= capacity) throw new SkillTreeNativeError({ call: api, reason: "changed" });
        return Array.from({ length: count }, (_, index) => field(bytes, index * 2168 + 88, 1024));
      },
      checkStoreOperand: (fd: number, writableDirectory: boolean) => {
        if (writableDirectory)
          call("faccessat", [I32, String, I32, I32], [fd, ".", 3, darwin ? 0x10 : 0x200]);
        checkAcl(fd);
        if (!darwin) {
          const raw = Buffer.alloc(32);
          call("ioctl", [I32, I64, U8Array], [fd, 0x80086601, raw]); // FS_IOC_GETFLAGS
          if (raw.readUInt32LE(0) & 0x20100830) restricted("inode-flags");
          call("ioctl", [I32, I64, U8Array], [fd, 0x801c581f, raw]); // FS_IOC_FSGETXATTR
          if (raw.readUInt32LE(12) !== 0 || raw.readUInt32LE(0) & 0x200) restricted("project");
        }
      },
      checkStoreBirth: (fd: number, directory: boolean) => {
        checkAcl(fd);
        const mask = darwin
          ? call("getumask", [], [])
          : Number.parseInt(
              /^[ \t]+(0[0-7]{3})(?:\n|$)/.exec(readMaskField("/proc/thread-self/status"))?.[1] ??
                "",
              8,
            );
        if (!Number.isInteger(mask) || mask & 0o700 || (directory && stat(fd).mode & 0o2000))
          restricted("creation-mode");
      },
      strongSync: (fd: number) => {
        if (darwin) call("fcntl", [I32, I32], [fd, 51]); // F_FULLFSYNC
        else call("fsync", [I32], [fd]);
      },
      setModifiedTime: (fd: number, nanoseconds: bigint) => {
        const timestamp = Buffer.alloc(32);
        const seconds = nanoseconds / 1_000_000_000n;
        const remainder = nanoseconds % 1_000_000_000n;
        for (const offset of [0, 16]) {
          timestamp.writeBigInt64LE(remainder < 0n ? seconds - 1n : seconds, offset);
          timestamp.writeBigInt64LE(
            remainder < 0n ? remainder + 1_000_000_000n : remainder,
            offset + 8,
          );
        }
        call("futimens", [I32, U8Array], [fd, timestamp]);
      },
      symlink: (literal: string, fd: number, name: string) => {
        if (
          Buffer.byteLength(literal) >= 4096 ||
          literal.includes("\0") ||
          Buffer.from(literal).toString() !== literal
        ) {
          throw new SkillTreeNativeError({ call: "symlinkat", reason: "invalid-name" });
        }
        call("symlinkat", [String, I32, String], [literal, fd, leaf(name)]);
      },
      readlink: (fd: number, name: string) => {
        const raw = Buffer.alloc(4096);
        const size = call(
          "readlinkat",
          [I32, String, U8Array, I64],
          [fd, leaf(name), raw, raw.length],
          I64,
        );
        if (size === raw.length)
          throw new SkillTreeNativeError({ call: "readlinkat", reason: "invalid-name" });
        return decodeName(raw.subarray(0, size), "readlinkat");
      },
      stat: (fd: number) => stat(fd),
      statAt: (fd: number, name: string) => {
        try {
          return stat(fd, leaf(name));
        } catch (error) {
          if (isSkillTreeNativeError(error) && error.reason === "missing") return null;
          throw error;
        }
      },
      names,
      read: (fd: number, bytes: Uint8Array) =>
        call("read", [I32, U8Array, I64], [fd, bytes, bytes.byteLength], I64),
      write: (fd: number, bytes: Uint8Array) =>
        call("write", [I32, U8Array, I64], [fd, bytes, bytes.byteLength], I64),
      chmod: (fd: number, mode: number) => {
        call("fchmod", [I32, I32], [fd, mode]);
      },
      rename: (
        from: number,
        source: string,
        to: number,
        target: string,
        mode: "plain" | "exclusive" | "exchange",
      ) => {
        const args = [from, leaf(source), to, leaf(target)];
        if (mode === "plain") call("renameat", [I32, String, I32, String], args);
        else
          call(
            darwin ? "renameatx_np" : "renameat2",
            [I32, String, I32, String, I32],
            [...args, mode === "exchange" ? 2 : darwin ? 4 : 1],
          );
      },
      unlink: (fd: number, name: string, kind: "file" | "directory") => {
        call(
          "unlinkat",
          [I32, String, I32],
          [fd, leaf(name), kind === "file" ? 0 : darwin ? 0x80 : 0x200],
        );
      },
      flock: (fd: number, mode: "exclusive-nonblocking" | "unlock") => {
        // LOCK_EX (2) | LOCK_NB (4) = 6; LOCK_UN = 8 on both Darwin and Linux.
        call("flock", [I32, I32], [fd, mode === "unlock" ? 8 : 6]);
      },
      sync: (fd: number) => {
        call("fsync", [I32], [fd]);
      },
      close,
    },
  };
}

export type SkillTreeNative = ReturnType<typeof openSkillTreeNative>["native"];
