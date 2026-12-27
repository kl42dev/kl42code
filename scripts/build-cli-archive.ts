#!/usr/bin/env node
/** Runtime archives must run without host Node, npm, or compilers. */
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  CLI_NAME,
  assertSignedByTeam,
  isMalformedPrivateVersion,
  LEGACY_APPLE_TEAM_ID,
  malformedPrivateVersionMessage,
  requireAppleTeamId,
} from "@t3tools/shared/brand";
import {
  cliArchivePrefix,
  isKl42CodeReleaseVersion,
  isWsReleaseVersion,
} from "@t3tools/shared/cliRelease";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isTarget, RESOURCE_DIRECTORY } from "../packages/provider-pi-durable/runtime/format.ts";
import {
  assertCompiledPiDurablePin,
  copyPiDurableBuildInput,
  readPiDurableBuildInput,
} from "./pi-durable/build-input.ts";
import { verifyMacPiDurableRuntimeSignatures } from "./pi-durable/macos-sign.ts";
import { fromYaml } from "@t3tools/shared/schemaYaml";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import rootPackageJson from "../package.json" with { type: "json" };
import serverPackageJson from "../apps/server/package.json" with { type: "json" };

import {
  createStagePatchedDependencies,
  createStageWorkspaceConfig,
  resolveFffNativeDependencies,
  STAGE_INSTALL_ARGS,
} from "./build-desktop-artifact.ts";
import { assertLinuxArm64PageCompatibility } from "./lib/linux-arm64-sea.ts";
import { selectCliRuntimeExternalDependencies } from "./lib/cli-external-packages.ts";
import { signWithJsign } from "./lib/windows-jsign.ts";
import { windowsSystemTar } from "./lib/windows-tar.ts";
import { resolveCatalogDependencies } from "./lib/resolve-catalog.ts";

const BuildPlatform = Schema.Literals(["mac", "linux", "win"]);
const BuildArch = Schema.Literals(["arm64", "x64"]);
type BuildPlatform = typeof BuildPlatform.Type;
type BuildArch = typeof BuildArch.Type;

const WorkspaceConfig = Schema.Struct({
  catalog: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  overrides: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  patchedDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  allowBuilds: Schema.optional(Schema.Record(Schema.String, Schema.Boolean)),
});
const decodeWorkspaceConfig = Schema.decodeEffect(fromYaml(WorkspaceConfig));
const encodeJsonString = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const StageWorkspaceConfig = Schema.Struct({
  supportedArchitectures: Schema.Struct({
    os: Schema.Array(Schema.String),
    cpu: Schema.Array(Schema.String),
    libc: Schema.optional(Schema.Array(Schema.String)),
  }),
  allowBuilds: Schema.optional(Schema.Record(Schema.String, Schema.Boolean)),
  patchedDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  overrides: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  nodeLinker: Schema.optional(Schema.Literals(["hoisted"])),
});
const encodeStageWorkspaceConfig = Schema.encodeEffect(fromYaml(StageWorkspaceConfig));

const RepoRoot = Effect.service(Path.Path).pipe(
  Effect.flatMap((path) => path.fromFileUrl(new URL("..", import.meta.url))),
);

export class CliArchiveLinuxArm64PageError extends Schema.TaggedError<CliArchiveLinuxArm64PageError>()(
  "CliArchiveLinuxArm64PageError",
  { executablePath: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `${this.executablePath} is not page-compatible with Linux arm64.`;
  }
}

export class CliArchiveCommandFailedError extends Schema.TaggedError<CliArchiveCommandFailedError>()(
  "CliArchiveCommandFailedError",
  { command: Schema.String, exitCode: Schema.Int },
) {
  override get message(): string {
    return `${this.command} exited with code ${this.exitCode}.`;
  }
}

export class CliArchiveInputMissingError extends Schema.TaggedError<CliArchiveInputMissingError>()(
  "CliArchiveInputMissingError",
  { inputPath: Schema.String, hint: Schema.String },
) {
  override get message(): string {
    return `Missing ${this.inputPath}. ${this.hint}`;
  }
}

export class CliArchivePreparedLibatomicError extends Schema.TaggedError<CliArchivePreparedLibatomicError>()(
  "CliArchivePreparedLibatomicError",
  { dir: Schema.String, reason: Schema.String },
) {
  override get message(): string {
    return `${this.dir} is not a usable libatomic bundle: ${this.reason}. Create one with \`node scripts/build-cli-archive.ts prepare-linux-libatomic\`.`;
  }
}

export function cliArchivePlatformKey(platform: BuildPlatform, arch: BuildArch): string {
  const nodePlatform = platform === "mac" ? "darwin" : platform === "win" ? "win32" : "linux";
  return `${nodePlatform}-${arch}`;
}

export function cliArchiveStem(version: string, platform: BuildPlatform, arch: BuildArch): string {
  return `${cliArchivePrefix(version)}-${version}-${cliArchivePlatformKey(platform, arch)}`;
}

export function cliArchiveFileName(version: string, platform: BuildPlatform, arch: BuildArch) {
  // Minimal hosts may lack xz, but tar and Node zlib handle gzip without it.
  return `${cliArchiveStem(version, platform, arch)}.${platform === "win" ? "zip" : "tar.gz"}`;
}

const runCommand = Effect.fn("runCommand")(function* (
  command: ChildProcess.Command,
  label: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.isStandardCommand(command)
      ? ChildProcess.make(command.command, command.args, {
          ...command.options,
          stdout: "inherit",
          stderr: "inherit",
        })
      : command,
  );
  const exitCode = Number(yield* child.exitCode);
  if (exitCode !== 0) {
    return yield* new CliArchiveCommandFailedError({ command: label, exitCode });
  }
});

const requireInput = Effect.fn("requireInput")(function* (inputPath: string, hint: string) {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(inputPath))) {
    return yield* new CliArchiveInputMissingError({ inputPath, hint });
  }
});

/** Installed runtimes cannot rely on pnpm's store layout surviving archival. */
const stageRuntimeExternals = Effect.fn("stageRuntimeExternals")(function* (input: {
  readonly repoRoot: string;
  readonly stageDir: string;
  readonly platform: BuildPlatform;
  readonly arch: BuildArch;
  readonly version: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const workspace = yield* decodeWorkspaceConfig(
    yield* fs.readFileString(path.join(input.repoRoot, "pnpm-workspace.yaml")),
  );
  const catalog = workspace.catalog ?? {};
  const serverDependencies = resolveCatalogDependencies(
    serverPackageJson.dependencies,
    catalog,
    "apps/server",
  );
  const fffNodeVersion = serverDependencies["@ff-labs/fff-node"];
  if (fffNodeVersion === undefined) {
    return yield* new CliArchiveInputMissingError({
      inputPath: "apps/server/package.json#dependencies['@ff-labs/fff-node']",
      hint: "The archive stages fff's platform binary from this version.",
    });
  }
  const dependencies = {
    ...selectCliRuntimeExternalDependencies(serverDependencies),
    ...resolveFffNativeDependencies(input.platform, input.arch, fffNodeVersion),
  };
  const patchedDependencies = createStagePatchedDependencies(
    workspace.patchedDependencies ?? {},
    dependencies,
  );

  yield* fs.writeFileString(
    path.join(input.stageDir, "package.json"),
    `${yield* encodeJsonString({
      name: "t3-runtime",
      version: input.version,
      private: true,
      packageManager: rootPackageJson.packageManager,
      dependencies,
    })}\n`,
  );
  yield* fs.writeFileString(
    path.join(input.stageDir, "pnpm-workspace.yaml"),
    yield* encodeStageWorkspaceConfig({
      ...createStageWorkspaceConfig({
        platform: input.platform,
        arch: input.arch,
        ...(workspace.allowBuilds ? { allowBuilds: workspace.allowBuilds } : {}),
        patchedDependencies,
        overrides: resolveCatalogDependencies(workspace.overrides ?? {}, catalog, "apps/server"),
      }),
      nodeLinker: "hoisted",
    }),
  );
  if (Object.keys(patchedDependencies).length > 0) {
    yield* fs.copy(path.join(input.repoRoot, "patches"), path.join(input.stageDir, "patches"));
  }

  const install = yield* resolveSpawnCommand("vp", [...STAGE_INSTALL_ARGS]);
  yield* runCommand(
    ChildProcess.make(install.command, install.args, {
      cwd: input.stageDir,
      shell: install.shell,
      stdout: "inherit",
      stderr: "inherit",
    }),
    "vp install --prod (cli archive runtime externals)",
  );

  const platformKey = cliArchivePlatformKey(input.platform, input.arch);
  const prebuildsDir = path.join(input.stageDir, "node_modules/node-pty/prebuilds");
  const foreignPrebuilds = (yield* fs
    .readDirectory(prebuildsDir)
    .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))).filter(
    (entry) => entry !== platformKey,
  );
  for (const entry of [
    "package.json",
    "pnpm-workspace.yaml",
    "pnpm-lock.yaml",
    "patches",
    "node_modules/.pnpm",
    "node_modules/.modules.yaml",
    "node_modules/.pnpm-workspace-state-v1.json",
    "node_modules/.bin",
    ...foreignPrebuilds.map((entry) => `node_modules/node-pty/prebuilds/${entry}`),
  ]) {
    yield* fs.remove(path.join(input.stageDir, entry), { recursive: true, force: true });
  }
  // Nested .bin shims are unused symlinks, which the npm registry rejects in tarballs.
  yield* removeNestedBinDirectories(fs, path, path.join(input.stageDir, "node_modules"));
});

const removeNestedBinDirectories = Effect.fn("build-cli-archive.removeNestedBinDirectories")(
  function* (
    fs: FileSystem.FileSystem,
    path: Path.Path,
    root: string,
  ): Effect.fn.Return<void, PlatformError.PlatformError> {
    const entries = yield* fs.readDirectory(root).pipe(Effect.orElseSucceed(() => []));
    for (const entry of entries) {
      const child = path.join(root, entry);
      if (entry === ".bin") {
        yield* fs.remove(child, { recursive: true, force: true });
        continue;
      }
      const info = yield* fs.stat(child).pipe(Effect.option);
      if (Option.isSome(info) && info.value.type === "Directory") {
        yield* removeNestedBinDirectories(fs, path, child);
      }
    }
  },
);

class CliArchiveBrandMismatchError extends Schema.TaggedError<CliArchiveBrandMismatchError>()(
  "CliArchiveBrandMismatchError",
  { version: Schema.String, inputPath: Schema.String },
) {
  override get message() {
    return `${this.inputPath} is missing or incompatible with ${this.version}. Rebuild the client with T3CODE_BRAND ${isKl42CodeReleaseVersion(this.version) ? "set to kl42" : "unset"}.`;
  }
}

export const stageWebClient = Effect.fn("stageWebClient")(function* (
  source: string,
  target: string,
  version: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const inputPath = path.join(source, "compiled-brand.txt");
  const marker = (yield* fs.exists(inputPath)) ? yield* fs.readFileString(inputPath) : undefined;
  if (isKl42CodeReleaseVersion(version) !== (marker === "kl42")) {
    return yield* new CliArchiveBrandMismatchError({ inputPath, version });
  }
  yield* fs.copy(source, target);
  const maps = (yield* fs.readDirectory(target, { recursive: true })).filter((entry) =>
    entry.endsWith(".map"),
  );
  for (const entry of maps) {
    yield* fs.remove(path.join(target, entry), { force: true });
  }
});

interface LibatomicNotice {
  readonly pkg: string;
  readonly version: string;
  readonly source: string;
}

const libatomicLicense = (notice: LibatomicNotice, license: string) =>
  [
    `libatomic.so.1 is copied from the Ubuntu package ${notice.pkg} ${notice.version}.`,
    `Source: ${notice.source}`,
    "",
    license,
  ].join("\n");

const parseLibatomicNotice = (text: string): LibatomicNotice | undefined => {
  const match =
    /^libatomic\.so\.1 is copied from the Ubuntu package (\S+) (\S+)\.\nSource: (https:\/\/launchpad\.net\/ubuntu\/\+source\/\S+)\n\n/.exec(
      text,
    );
  return match ? { pkg: match[1]!, version: match[2]!, source: match[3]! } : undefined;
};

// Vendored because CI runner images strip /usr/share/doc.
const readVendoredLibatomicLicense = Effect.fn("readVendoredLibatomicLicense")(function* (
  repoRoot: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fs.readFileString(path.join(repoRoot, "scripts/licenses/libatomic.LICENSE"));
});

const ELF_MACHINE_ARCH: Readonly<Record<number, BuildArch>> = { 62: "x64", 183: "arm64" };

/** The arch of a 64-bit little-endian ELF shared object, or undefined for anything else. */
export function linuxSharedObjectArch(bytes: Uint8Array): BuildArch | undefined {
  const isElf64Le =
    bytes.length >= 20 &&
    bytes[0] === 0x7f &&
    bytes[1] === 0x45 &&
    bytes[2] === 0x4c &&
    bytes[3] === 0x46 &&
    bytes[4] === 2 &&
    bytes[5] === 1;
  if (!isElf64Le) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const sharedObject = view.getUint16(16, true) === 3;
  return sharedObject ? ELF_MACHINE_ARCH[view.getUint16(18, true)] : undefined;
}

const sha256 = (bytes: Uint8Array) =>
  Effect.flatMap(Effect.service(Digest.Digest), (digest) => digest.digestHex(Digest.sha256, bytes));

export const LINUX_LIBATOMIC_DIR_ENV = "T3CODE_CLI_LINUX_LIBATOMIC_DIR";
const LIBATOMIC = "libatomic.so.1";
const LIBATOMIC_LICENSE = "libatomic.so.1.LICENSE";
const LIBATOMIC_PROVENANCE = "provenance.json";

const LibatomicProvenance = Schema.Struct({
  package: Schema.String,
  version: Schema.String,
  source: Schema.String,
  arch: BuildArch,
  preparedFrom: Schema.Struct({ file: Schema.String, sha256: Schema.NullOr(Schema.String) }),
  sha256: Schema.Struct({ [LIBATOMIC]: Schema.String, [LIBATOMIC_LICENSE]: Schema.String }),
});
const decodeLibatomicProvenance = Schema.decodeEffect(Schema.fromJsonString(LibatomicProvenance));
const encodeLibatomicProvenance = Schema.encodeEffect(Schema.fromJsonString(LibatomicProvenance));

/** Checks a prepared-libatomic bundle for the target arch; nothing in it may be a link or extra file. */
export const readPreparedLibatomic = Effect.fn("readPreparedLibatomic")(function* (input: {
  readonly dir: string;
  readonly arch: BuildArch;
  readonly repoRoot: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const reject = (reason: string) =>
    Effect.fail(new CliArchivePreparedLibatomicError({ dir: input.dir, reason }));
  const dirInfo = yield* fs.lstat(input.dir).pipe(Effect.option);
  if (Option.isNone(dirInfo) || dirInfo.value.type !== "Directory") {
    return yield* reject("it is not a directory");
  }
  const expected = [LIBATOMIC, LIBATOMIC_LICENSE, LIBATOMIC_PROVENANCE];
  const unexpected = (yield* fs.readDirectory(input.dir)).filter(
    (entry) => !expected.includes(entry),
  );
  if (unexpected.length > 0) {
    return yield* reject(`unexpected entries ${unexpected.join(", ")}`);
  }
  for (const name of expected) {
    const info = yield* fs.lstat(path.join(input.dir, name)).pipe(Effect.option);
    if (Option.isNone(info)) return yield* reject(`missing ${name}`);
    if (info.value.type !== "File") {
      return yield* reject(`${name} is a ${info.value.type}, not a regular file`);
    }
  }

  const libatomic = yield* fs.readFile(path.join(input.dir, LIBATOMIC));
  const arch = linuxSharedObjectArch(libatomic);
  if (arch !== input.arch) {
    return yield* reject(
      `${LIBATOMIC} is ${arch ? `a linux-${arch}` : "not a 64-bit little-endian ELF"} shared object, expected linux-${input.arch}`,
    );
  }
  const licenseBytes = yield* fs.readFile(path.join(input.dir, LIBATOMIC_LICENSE));
  const license = new TextDecoder().decode(licenseBytes);
  const notice = parseLibatomicNotice(license);
  if (
    notice === undefined ||
    license !== libatomicLicense(notice, yield* readVendoredLibatomicLicense(input.repoRoot))
  ) {
    return yield* reject(
      `${LIBATOMIC_LICENSE} must be the Ubuntu package and source notice followed by scripts/licenses/libatomic.LICENSE`,
    );
  }
  const provenance = yield* fs.readFileString(path.join(input.dir, LIBATOMIC_PROVENANCE)).pipe(
    Effect.flatMap(decodeLibatomicProvenance),
    Effect.catch(() => reject(`${LIBATOMIC_PROVENANCE} is not valid`)),
  );
  if (
    provenance.arch !== input.arch ||
    provenance.package !== notice.pkg ||
    provenance.version !== notice.version ||
    provenance.source !== notice.source ||
    provenance.sha256[LIBATOMIC] !== (yield* sha256(libatomic)) ||
    provenance.sha256[LIBATOMIC_LICENSE] !== (yield* sha256(licenseBytes))
  ) {
    return yield* reject(`${LIBATOMIC_PROVENANCE} does not match the bundled files`);
  }
  return { libatomic, license, provenance };
});

/** Turns libatomic from a Linux-built archive or its extracted tree into a bundle a non-Linux host can package. */
export const prepareLinuxLibatomic = Effect.fn("prepareLinuxLibatomic")(function* (input: {
  readonly from: string;
  readonly outputDir: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repoRoot = yield* RepoRoot;
  const from = path.resolve(input.from);
  const reject = (reason: string) =>
    Effect.fail(new CliArchivePreparedLibatomicError({ dir: from, reason }));
  const fromInfo = yield* fs.stat(from);
  let root = from;
  let archiveSha256: string | null = null;
  if (fromInfo.type === "File") {
    archiveSha256 = yield* sha256(yield* fs.readFile(from));
    root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-libatomic-" });
    yield* runCommand(ChildProcess.make("tar", ["-xzf", from, "-C", root]), "tar (extract)");
  }
  // Accept the archive's content directory or a directory holding only that.
  const children = yield* fs.readDirectory(root);
  const libDir =
    !children.includes("lib") && children.length === 1
      ? path.join(root, children[0]!, "lib")
      : path.join(root, "lib");
  for (const name of [LIBATOMIC, LIBATOMIC_LICENSE]) {
    const info = yield* fs.lstat(path.join(libDir, name)).pipe(Effect.option);
    if (Option.isNone(info) || info.value.type !== "File") {
      return yield* reject(`${path.relative(root, path.join(libDir, name))} is not a regular file`);
    }
  }
  const libatomic = yield* fs.readFile(path.join(libDir, LIBATOMIC));
  const arch = linuxSharedObjectArch(libatomic);
  const notice = parseLibatomicNotice(
    yield* fs.readFileString(path.join(libDir, LIBATOMIC_LICENSE)),
  );
  if (arch === undefined) return yield* reject(`${LIBATOMIC} is not a 64-bit ELF shared object`);
  if (notice === undefined) {
    return yield* reject(`${LIBATOMIC_LICENSE} lacks the Ubuntu package and source notice`);
  }

  const outputDir = path.resolve(input.outputDir);
  if ((yield* fs.readDirectory(outputDir).pipe(Effect.orElseSucceed(() => []))).length > 0) {
    return yield* reject(`the output directory ${outputDir} is not empty`);
  }
  yield* fs.makeDirectory(outputDir, { recursive: true });
  // The notice comes from the Linux build; the license text is this checkout's, as a native build writes it.
  const license = new TextEncoder().encode(
    libatomicLicense(notice, yield* readVendoredLibatomicLicense(repoRoot)),
  );
  yield* fs.writeFile(path.join(outputDir, LIBATOMIC), libatomic);
  yield* fs.writeFile(path.join(outputDir, LIBATOMIC_LICENSE), license);
  const provenance: typeof LibatomicProvenance.Type = {
    package: notice.pkg,
    version: notice.version,
    source: notice.source,
    arch,
    preparedFrom: { file: path.basename(from), sha256: archiveSha256 },
    sha256: {
      [LIBATOMIC]: yield* sha256(libatomic),
      [LIBATOMIC_LICENSE]: yield* sha256(license),
    },
  };
  yield* fs.writeFileString(
    path.join(outputDir, LIBATOMIC_PROVENANCE),
    `${yield* encodeLibatomicProvenance(provenance)}\n`,
  );
  yield* Effect.log(
    `[cli-archive] Prepared linux-${arch} ${LIBATOMIC} (${notice.pkg} ${notice.version}) in ${outputDir}.`,
  );
  return outputDir;
}, Effect.scoped);

/** A non-Linux host has no ldd or dpkg, so it ships a bundle prepared from a Linux build. */
export const stagePreparedLinuxLibatomic = Effect.fn("stagePreparedLinuxLibatomic")(
  function* (input: {
    readonly repoRoot: string;
    readonly contentDir: string;
    readonly executablePath: string;
    readonly arch: BuildArch;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const hostPlatform = yield* HostProcess.Platform;
    const configured = yield* Config.String(LINUX_LIBATOMIC_DIR_ENV).pipe(Config.option);
    if (Option.isNone(configured) || configured.value.trim() === "") {
      return yield* new CliArchiveInputMissingError({
        inputPath: LINUX_LIBATOMIC_DIR_ENV,
        hint: `A Linux archive built on ${hostPlatform} needs libatomic from a Linux build. Set ${LINUX_LIBATOMIC_DIR_ENV} to a directory made by \`node scripts/build-cli-archive.ts prepare-linux-libatomic --from <Linux t3 archive> --output-dir <dir>\`.`,
      });
    }
    const dir = path.resolve(configured.value.trim());
    const bundle = yield* readPreparedLibatomic({
      dir,
      arch: input.arch,
      repoRoot: input.repoRoot,
    });
    const libDir = path.join(input.contentDir, "lib");
    yield* fs.makeDirectory(libDir);
    yield* fs.writeFile(path.join(libDir, LIBATOMIC), bundle.libatomic);
    yield* fs.writeFileString(path.join(libDir, LIBATOMIC_LICENSE), bundle.license);
    for (const name of [LIBATOMIC, LIBATOMIC_LICENSE]) {
      yield* fs.chmod(path.join(libDir, name), 0o644);
    }
    // patchelf edits ELF files on any host; Homebrew ships it for macOS.
    yield* runCommand(
      ChildProcess.make("patchelf", ["--set-rpath", "$ORIGIN/lib", input.executablePath]),
      "patchelf --set-rpath",
    ).pipe(
      Effect.mapError((error) =>
        error._tag === "PlatformError" && error.reason._tag === "NotFound"
          ? new CliArchiveInputMissingError({
              inputPath: "patchelf",
              hint: "It sets t3's RUNPATH to the bundled libatomic. Install it, for example with `brew install patchelf`.",
            })
          : error,
      ),
    );
    const { provenance } = bundle;
    yield* Effect.log(
      `[cli-archive] Cross-packaged on ${hostPlatform}: bundled ${LIBATOMIC} (${provenance.package} ${provenance.version}, sha256 ${provenance.sha256[LIBATOMIC]}) prepared from ${provenance.preparedFrom.file}${provenance.preparedFrom.sha256 ? ` (sha256 ${provenance.preparedFrom.sha256})` : ""}. ldd and dpkg checks did not run; smoke-test the archive on Linux.`,
    );
  },
);

/** Node links libatomic.so.1, which Ubuntu server and container images lack, so t3 carries its own. */
const bundleLinuxLibatomic = Effect.fn("bundleLinuxLibatomic")(function* (input: {
  readonly repoRoot: string;
  readonly contentDir: string;
  readonly executablePath: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const ldd = yield* spawner.string(ChildProcess.make("ldd", [input.executablePath]));
  const source = /libatomic\.so\.1 => (\/\S+)/.exec(ldd)?.[1];
  if (source === undefined) {
    return yield* new CliArchiveInputMissingError({
      inputPath: "libatomic.so.1",
      hint: `ldd did not resolve it for ${input.executablePath}. Install libatomic1 on the build host.`,
    });
  }
  yield* fs.makeDirectory(path.join(input.contentDir, "lib"));
  yield* fs.copyFile(source, path.join(input.contentDir, "lib/libatomic.so.1"));

  // libatomic is GPL-3.0-or-later WITH GCC-exception-3.1, so its terms and source travel with it.
  const owner = yield* spawner.string(
    ChildProcess.make("dpkg-query", ["-S", yield* fs.realPath(source)]),
  );
  // Keep the arch qualifier so a second installed arch cannot add its own line.
  const [, qualifiedPkg, pkg] = /^(([^:\s]+)(?::[^:\s]+)?): /.exec(owner) ?? [];
  const versions = qualifiedPkg
    ? yield* spawner.string(
        ChildProcess.make("dpkg-query", [
          "-W",
          "-f=${Version} ${source:Package} ${source:Version}",
          qualifiedPkg,
        ]),
      )
    : "";
  const [version, sourcePackage, sourceVersion] = versions.trim().split(" ");
  if (!pkg || !version || !sourcePackage || !sourceVersion) {
    return yield* new CliArchiveInputMissingError({
      inputPath: `dpkg package for ${source}`,
      hint: "The archive copies libatomic's license and source reference from its Ubuntu package.",
    });
  }
  yield* fs.writeFileString(
    path.join(input.contentDir, "lib/libatomic.so.1.LICENSE"),
    libatomicLicense(
      {
        pkg,
        version,
        source: `https://launchpad.net/ubuntu/+source/${sourcePackage}/${sourceVersion}`,
      },
      yield* readVendoredLibatomicLicense(input.repoRoot),
    ),
  );

  // RUNPATH resolves through symlinks and is not inherited by child processes, unlike LD_LIBRARY_PATH.
  yield* runCommand(
    ChildProcess.make("patchelf", ["--set-rpath", "$ORIGIN/lib", input.executablePath]),
    "patchelf --set-rpath",
  );
  yield* Effect.log(`[cli-archive] Bundled ${source} as lib/libatomic.so.1.`);
});

const MacSigningConfig = Config.all({
  identity: Config.String("T3CODE_CLI_MAC_SIGN_IDENTITY").pipe(Config.option),
  appleApiKey: Config.String("APPLE_API_KEY").pipe(Config.option),
  appleApiKeyId: Config.String("APPLE_API_KEY_ID").pipe(Config.option),
  appleApiIssuer: Config.String("APPLE_API_ISSUER").pipe(Config.option),
});

export class CliArchiveNotarizationRejectedError extends Schema.TaggedError<CliArchiveNotarizationRejectedError>()(
  "CliArchiveNotarizationRejectedError",
  { submissionId: Schema.String, status: Schema.String },
) {
  override get message(): string {
    return `Apple notarization ${this.submissionId} is ${this.status}, not Accepted.`;
  }
}

const NotarySubmission = Schema.Struct({
  id: Schema.NonEmptyString,
  status: Schema.optional(Schema.String),
});
// Final failures from Apple's Notary API. "In Progress" is pending and has no log yet.
const rejectedNotaryStatuses: ReadonlySet<string> = new Set(["Invalid", "Rejected"]);
const decodeNotarySubmission = Schema.decodeEffect(Schema.fromJsonString(NotarySubmission));

/** Notarization runs only for a Developer ID identity with all three App Store Connect key values. */
const resolveNotaryCredentials = Effect.fn("resolveNotaryCredentials")(function* () {
  const signing = yield* MacSigningConfig;
  const identity = Option.getOrUndefined(signing.identity)?.trim() || "-";
  const key = Option.getOrUndefined(signing.appleApiKey);
  const keyId = Option.getOrUndefined(signing.appleApiKeyId);
  const issuer = Option.getOrUndefined(signing.appleApiIssuer);
  const credentials =
    identity !== "-" && key && keyId && issuer
      ? Option.some(["--key", key, "--key-id", keyId, "--issuer", issuer])
      : Option.none<ReadonlyArray<string>>();
  return { identity, credentials };
});

const notarytool = Effect.fn("notarytool")(function* (
  args: ReadonlyArray<string>,
  credentials: ReadonlyArray<string>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make("xcrun", ["notarytool", ...args, ...credentials, "--output-format", "json"], {
      stdout: "pipe",
      stderr: "inherit",
    }),
  );
  const [stdout, exitCode] = yield* Effect.all(
    [Stream.mkString(Stream.decodeText(child.stdout)), child.exitCode],
    { concurrency: "unbounded" },
  );
  const submission = yield* decodeNotarySubmission(stdout).pipe(Effect.option);
  const status = Option.getOrUndefined(submission)?.status;
  // A finished submission reports its status even when notarytool exits non-zero for it.
  if (Option.isSome(submission) && status !== undefined && rejectedNotaryStatuses.has(status)) {
    yield* runCommand(
      ChildProcess.make("xcrun", ["notarytool", "log", submission.value.id, ...credentials]),
      "notarytool log",
    ).pipe(Effect.ignore);
    return yield* new CliArchiveNotarizationRejectedError({
      submissionId: submission.value.id,
      status,
    });
  }
  if (Number(exitCode) !== 0 || Option.isNone(submission)) {
    return yield* new CliArchiveCommandFailedError({
      command: `notarytool ${args[0]}`,
      exitCode: Number(exitCode),
    });
  }
  return submission.value;
}, Effect.scoped);

const requireAccepted = Effect.fn("requireAccepted")(function* (
  submission: typeof NotarySubmission.Type,
) {
  if (submission.status !== "Accepted") {
    return yield* new CliArchiveNotarizationRejectedError({
      submissionId: submission.id,
      status: submission.status ?? "without a status",
    });
  }
  yield* Effect.log(`[cli-archive] Notarized t3 (${submission.id}).`);
});

export class CliArchiveSigningTeamError extends Schema.TaggedError<CliArchiveSigningTeamError>()(
  "CliArchiveSigningTeamError",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

export class CliArchiveVersionError extends Schema.TaggedError<CliArchiveVersionError>()(
  "CliArchiveVersionError",
  { version: Schema.String },
) {
  override get message(): string {
    return malformedPrivateVersionMessage(this.version);
  }
}

/** Runs before any check that can fail: a stale id would let await-notarization approve old bytes. */
const startRelease = Effect.fn("startRelease")(function* (input: {
  readonly version: string;
  readonly notarySubmissionFile: Option.Option<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  if (Option.isSome(input.notarySubmissionFile)) {
    yield* fs.remove(input.notarySubmissionFile.value, { force: true });
  }
  if (isMalformedPrivateVersion(input.version)) {
    return yield* new CliArchiveVersionError({ version: input.version });
  }
});

const signingTeamFailure = (cause: unknown) =>
  new CliArchiveSigningTeamError({
    reason: cause instanceof Error ? cause.message : String(cause),
  });

const codesignDetails = Effect.fn("codesignDetails")(function* (target: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* spawner.string(ChildProcess.make("codesign", ["-dvv", target]), {
    includeStderr: true,
  });
});

/** Apple Silicon requires signed binaries; notarization's hardened runtime also requires every native addon signed. */
export const signMacArchiveContents = Effect.fn("signMacArchiveContents")(function* (input: {
  readonly repoRoot: string;
  readonly contentDir: string;
  readonly executablePath: string;
  readonly notarySubmissionFile: Option.Option<string>;
  readonly version: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* startRelease(input);
  const { identity, credentials } = yield* resolveNotaryCredentials();
  const env = yield* HostProcess.Environment;
  // Checked before anything is signed; the ad hoc signature of a local build names no team.
  const teamId =
    identity === "-"
      ? undefined
      : isKl42CodeReleaseVersion(input.version)
        ? yield* Effect.try({ try: () => requireAppleTeamId(env), catch: signingTeamFailure })
        : isWsReleaseVersion(input.version)
          ? LEGACY_APPLE_TEAM_ID
          : undefined;
  const deferred = Option.getOrUndefined(input.notarySubmissionFile);

  const entitlements = path.join(input.repoRoot, "apps/server/resources/cli-entitlements.plist");
  const libraries = (yield* fs.readDirectory(input.contentDir, { recursive: true }))
    .filter(
      (entry) =>
        !entry.startsWith(`${RESOURCE_DIRECTORY}/`) &&
        (entry.endsWith(".node") ||
          entry.endsWith(".dylib") ||
          entry.endsWith("spawn-helper") ||
          entry.endsWith("t3-resource-monitor")),
    )
    .map((entry) => path.join(input.contentDir, entry));

  for (const target of [...libraries, input.executablePath]) {
    const executableName = path.basename(target);
    yield* runCommand(
      ChildProcess.make("codesign", [
        "--force",
        "--sign",
        identity,
        ...(identity === "-" ? [] : ["--options", "runtime", "--timestamp"]),
        // Local Network rules key on this identifier; ad hoc signing would derive
        // one from Node's Mach-O UUID instead of the executable name.
        ...(target === input.executablePath || executableName === "t3-resource-monitor"
          ? [
              "--identifier",
              target === input.executablePath && isKl42CodeReleaseVersion(input.version)
                ? CLI_NAME
                : executableName,
            ]
          : []),
        ...(target === input.executablePath ? ["--entitlements", entitlements] : []),
        target,
      ]),
      `codesign ${path.relative(input.contentDir, target)}`,
    );
  }
  if (teamId !== undefined) {
    const details = yield* codesignDetails(input.executablePath);
    yield* Effect.try({
      try: () => assertSignedByTeam(details, teamId),
      catch: signingTeamFailure,
    });
  }
  if (identity === "-") {
    yield* Effect.log("[cli-archive] Signed ad hoc (no T3CODE_CLI_MAC_SIGN_IDENTITY).");
    return;
  }
  if (Option.isNone(credentials)) {
    yield* Effect.logWarning(
      "[cli-archive] Developer ID signed but not notarized (missing APPLE_API_KEY*).",
    );
    return;
  }
  // notarytool requires an archive; bare executables rely on online tickets because they cannot be stapled.
  const companion = path.join(input.contentDir, RESOURCE_DIRECTORY);
  const notarizeRoot = (yield* fs.exists(companion)) ? input.contentDir : input.executablePath;
  const notarizeDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-notarize-" });
  const notarizeZip = path.join(notarizeDir, "t3.zip");
  yield* runCommand(
    ChildProcess.make("ditto", ["-c", "-k", "--keepParent", notarizeRoot, notarizeZip]),
    "ditto (notarization zip)",
  );
  const submission = yield* notarytool(
    ["submit", notarizeZip, ...(deferred === undefined ? ["--wait"] : [])],
    credentials.value,
  ).pipe(Effect.ensuring(fs.remove(notarizeZip, { force: true }).pipe(Effect.ignore)));
  if (deferred === undefined) {
    yield* requireAccepted(submission);
    return;
  }
  // The ticket lives with Apple, not in the archive, so the archive bytes are final before approval.
  yield* fs.writeFileString(deferred, submission.id);
  yield* Effect.log(
    `[cli-archive] Submitted t3 for notarization (${submission.id}). Run await-notarization before publishing.`,
  );
});

/** Publication gate for a deferred submission: fails unless Apple accepted it. */
export const awaitCliNotarization = Effect.fn("awaitCliNotarization")(function* (
  submissionFile: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const { credentials } = yield* resolveNotaryCredentials();
  const submitted = yield* fs.exists(submissionFile);
  if (Option.isNone(credentials)) {
    if (submitted) {
      return yield* new CliArchiveInputMissingError({
        inputPath: "T3CODE_CLI_MAC_SIGN_IDENTITY and APPLE_API_KEY*",
        hint: `${submissionFile} names a submission, but its credentials are not set.`,
      });
    }
    yield* Effect.log("[cli-archive] No notarization to await (signing or APPLE_API_KEY* unset).");
    return;
  }
  if (!submitted) {
    return yield* new CliArchiveInputMissingError({
      inputPath: submissionFile,
      hint: "Notarization is configured, but build-cli-archive recorded no submission.",
    });
  }
  const id = (yield* fs.readFileString(submissionFile)).trim();
  yield* requireAccepted(yield* notarytool(["wait", id], credentials.value));
});

const WindowsSigningConfig = Config.all({
  endpoint: Config.String("AZURE_TRUSTED_SIGNING_ENDPOINT").pipe(Config.option),
  accountName: Config.String("AZURE_TRUSTED_SIGNING_ACCOUNT_NAME").pipe(Config.option),
  certificateProfileName: Config.String("AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME").pipe(
    Config.option,
  ),
});

/** Node's Windows --build-sea leaves a stale Authenticode offset pointing into rebuilt resources instead of certificates. */
const stripStaleAuthenticodeEntry = Effect.fn("stripStaleAuthenticodeEntry")(function* (
  executablePath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const bytes = yield* fs.readFile(executablePath);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const peOffset = view.getUint32(0x3c, true);
  if (view.getUint32(peOffset, true) !== 0x00004550) {
    return yield* new CliArchiveInputMissingError({
      inputPath: executablePath,
      hint: "Expected a PE executable to strip the stale signature entry from.",
    });
  }
  const optionalHeader = peOffset + 24;
  const magic = view.getUint16(optionalHeader, true);
  // PE data directories start at +112 (PE32+) or +96 (PE32); index 4 holds the certificate offset and size.
  const securityEntry = optionalHeader + (magic === 0x20b ? 112 : 96) + 4 * 8;
  const offset = view.getUint32(securityEntry, true);
  const size = view.getUint32(securityEntry + 4, true);
  if (offset === 0 && size === 0) return;
  if (offset + size === bytes.byteLength) {
    // Let signtool replace intact certificate tables ending at EOF.
    return;
  }
  view.setUint32(securityEntry, 0, true);
  view.setUint32(securityEntry + 4, 0, true);
  yield* fs.writeFile(executablePath, bytes);
  yield* Effect.log(
    `[cli-archive] Cleared the stale Authenticode entry (offset ${String(offset)}, size ${String(size)}) left by --build-sea.`,
  );
});

const signWindowsExecutable = Effect.fn("signWindowsExecutable")(function* (
  executablePath: string,
) {
  const signing = yield* WindowsSigningConfig;
  const endpoint = Option.getOrUndefined(signing.endpoint);
  const accountName = Option.getOrUndefined(signing.accountName);
  const profile = Option.getOrUndefined(signing.certificateProfileName);
  if (!endpoint || !accountName || !profile) {
    yield* Effect.log("[cli-archive] Windows signing disabled (missing Azure Trusted Signing).");
    return;
  }
  yield* stripStaleAuthenticodeEntry(executablePath);
  if ((yield* HostProcess.Platform) !== "win32") {
    yield* signWithJsign(executablePath);
    yield* Effect.log("[cli-archive] Signed t3.exe (Azure Trusted Signing via jsign).");
    return;
  }
  const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
  const script = [
    "$ErrorActionPreference = 'Stop';",
    "Invoke-TrustedSigning",
    `-Endpoint ${quote(endpoint)}`,
    `-CodeSigningAccountName ${quote(accountName)}`,
    `-CertificateProfileName ${quote(profile)}`,
    "-FileDigest 'SHA256'",
    "-TimestampRfc3161 'http://timestamp.acs.microsoft.com'",
    "-TimestampDigest 'SHA256'",
    `-Files ${quote(executablePath)}`,
  ].join(" ");
  yield* runCommand(
    ChildProcess.make("pwsh", ["-NoProfile", "-NonInteractive", "-Command", script]),
    "Invoke-TrustedSigning t3.exe",
  );
  yield* Effect.log("[cli-archive] Signed t3.exe (Azure Trusted Signing).");
});

/** npm rejects Linux hardlink entries; macOS pnpm clones, and bsdtar lacks --hard-dereference. */
export function cliArchiveTarArgs(input: {
  readonly platform: BuildPlatform;
  readonly gnuTar: boolean;
  readonly archivePath: string;
  readonly stageRoot: string;
  readonly stem: string;
}): ReadonlyArray<string> {
  return [
    ...(input.platform === "linux" && input.gnuTar ? ["--hard-dereference"] : []),
    "-czf",
    input.archivePath,
    "-C",
    input.stageRoot,
    input.stem,
  ];
}

/** Gives each hardlinked file its own inode, as GNU tar's --hard-dereference does in the archive. */
export const dereferenceHardLinks = Effect.fn("dereferenceHardLinks")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const entry of yield* fs.readDirectory(root, { recursive: true })) {
    const target = path.join(root, entry);
    const info = yield* fs.lstat(target);
    if (info.type !== "File" || Option.getOrElse(info.nlink, () => 1n) <= 1n) continue;
    const copy = `${target}.t3-unlink`;
    yield* fs.copyFile(target, copy);
    yield* fs.chmod(copy, info.mode & 0o7777);
    yield* fs.rename(copy, target);
  }
});

export const buildCliArchive = Effect.fn("buildCliArchive")(function* (input: {
  readonly platform: BuildPlatform;
  readonly arch: BuildArch;
  readonly version: string;
  readonly outputDir: string;
  readonly resourceMonitorDir: Option.Option<string>;
  readonly notarySubmissionFile: Option.Option<string>;
}) {
  yield* startRelease(input);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repoRoot = yield* RepoRoot;
  const serverDir = path.join(repoRoot, "apps/server");
  const executableName = input.platform === "win" ? "t3.exe" : "t3";
  // tsdown suffixes cross-built executables; prefer the exact target over the plain host build.
  const targetKey = `${input.platform === "mac" ? "darwin" : input.platform}-${input.arch}`;
  const piDurable = yield* readPiDurableBuildInput(isTarget(targetKey) ? targetKey : undefined);
  const targetExecutable = path.join(
    serverDir,
    "dist-exe",
    `t3-${targetKey}${input.platform === "win" ? ".exe" : ""}`,
  );
  // The unsuffixed executable is valid only for the host platform and architecture.
  const hostPlatform = yield* HostProcess.Platform;
  const hostKey = `${hostPlatform === "win32" ? "win" : hostPlatform}-${yield* HostProcess.Architecture}`;
  const builtExecutable = (yield* fs.exists(targetExecutable))
    ? targetExecutable
    : targetKey === hostKey
      ? path.join(serverDir, "dist-exe", executableName)
      : targetExecutable;
  const webClient = path.join(serverDir, "dist/client");
  const resourceMonitorDir = Option.getOrElse(input.resourceMonitorDir, () =>
    path.join(serverDir, "dist/resource-monitor"),
  );

  yield* requireInput(
    builtExecutable,
    `Run \`node apps/server/scripts/cli.ts build-exe${targetKey === hostKey ? "" : ` --target ${targetKey}`}\` first.`,
  );
  if (piDurable !== undefined) {
    yield* assertCompiledPiDurablePin([builtExecutable], piDurable.digest);
    if (piDurable.target === "darwin-arm64" && hostPlatform === "darwin") {
      yield* verifyMacPiDurableRuntimeSignatures(piDurable.directory, piDurable.manifest);
    }
  }
  yield* requireInput(path.join(webClient, "index.html"), "Run `vp run --filter t3 build` first.");
  yield* requireInput(
    resourceMonitorDir,
    "Build the resource monitor or pass --resource-monitor-dir.",
  );

  const stem = cliArchiveStem(input.version, input.platform, input.arch);
  const stageRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-archive-" });
  const contentDir = path.join(stageRoot, stem);
  yield* fs.makeDirectory(contentDir, { recursive: true });

  yield* Effect.log(`[cli-archive] Staging ${stem}...`);
  yield* fs.copyFile(builtExecutable, path.join(contentDir, executableName));
  yield* stageWebClient(webClient, path.join(contentDir, "client"), input.version);
  yield* fs.copy(resourceMonitorDir, path.join(contentDir, "resource-monitor"));
  yield* stageRuntimeExternals({
    repoRoot,
    stageDir: contentDir,
    platform: input.platform,
    arch: input.arch,
    version: input.version,
  });

  const executablePath = path.join(contentDir, executableName);
  if (input.platform === "linux" && hostPlatform === "linux") {
    yield* bundleLinuxLibatomic({ repoRoot, contentDir, executablePath });
  } else if (input.platform === "linux") {
    yield* stagePreparedLinuxLibatomic({ repoRoot, contentDir, executablePath, arch: input.arch });
  }
  // TEMPORARY one-time Node fix. Remove when fixed: https://github.com/nodejs/node/issues/67048
  if (input.platform === "linux" && input.arch === "arm64") {
    const bytes = yield* fs.readFile(executablePath);
    yield* Effect.try({
      try: () => assertLinuxArm64PageCompatibility(bytes),
      catch: (cause) => new CliArchiveLinuxArm64PageError({ executablePath, cause }),
    });
  }
  if (piDurable !== undefined) {
    yield* copyPiDurableBuildInput(piDurable, path.join(contentDir, RESOURCE_DIRECTORY));
  }
  if (input.platform === "mac") {
    yield* signMacArchiveContents({
      version: input.version,
      repoRoot,
      contentDir,
      executablePath,
      notarySubmissionFile: input.notarySubmissionFile,
    });
  } else if (input.platform === "win") {
    yield* signWindowsExecutable(executablePath);
  }
  if (input.platform !== "win") {
    yield* fs.chmod(executablePath, 0o755);
  }

  yield* fs.makeDirectory(input.outputDir, { recursive: true });
  const archivePath = path.join(
    input.outputDir,
    cliArchiveFileName(input.version, input.platform, input.arch),
  );
  yield* fs.remove(archivePath, { force: true });
  if (input.platform === "win" && hostPlatform !== "win32") {
    yield* runCommand(
      ChildProcess.make("zip", ["-q", "-r", "-X", path.resolve(archivePath), stem], {
        cwd: stageRoot,
      }),
      "zip",
    );
  } else if (input.platform === "win") {
    // Windows ships bsdtar, which writes zip natively. Name it by path: under
    // the Git Bash shell CI uses, a bare `tar` is GNU tar, which neither
    // writes zip nor accepts a drive-letter path.
    yield* runCommand(
      ChildProcess.make(windowsSystemTar(), ["-a", "-c", "-f", archivePath, "-C", stageRoot, stem]),
      "tar (zip)",
    );
  } else {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const gnuTar = (yield* spawner.string(ChildProcess.make("tar", ["--version"]))).includes(
      "GNU tar",
    );
    if (input.platform === "linux" && !gnuTar) yield* dereferenceHardLinks(contentDir);
    yield* runCommand(
      ChildProcess.make(
        "tar",
        cliArchiveTarArgs({ platform: input.platform, gnuTar, archivePath, stageRoot, stem }),
      ),
      "tar (gzip)",
    );
  }
  const stat = yield* fs.stat(archivePath);
  yield* Effect.log(`[cli-archive] Wrote ${archivePath} (${String(stat.size)} bytes).`);
  return archivePath;
});

const command = Command.make(
  "build-cli-archive",
  {
    platform: Flag.Literals("platform", BuildPlatform.literals),
    arch: Flag.Literals("arch", BuildArch.literals),
    version: Flag.String("version").pipe(
      Flag.withDescription("Release version for the archive name."),
    ),
    outputDir: Flag.String("output-dir").pipe(Flag.withDefault("release-cli")),
    resourceMonitorDir: Flag.String("resource-monitor-dir").pipe(
      Flag.withDescription(
        "Directory laid out like dist/resource-monitor (defaults to apps/server/dist/resource-monitor).",
      ),
      Flag.optional,
    ),
    notarySubmissionFile: Flag.String("notary-submission-file").pipe(
      Flag.withDescription(
        "macOS: submit for notarization without waiting and write the submission id here. Publish only after await-notarization succeeds.",
      ),
      Flag.optional,
    ),
  },
  (input) => buildCliArchive(input).pipe(Effect.scoped),
).pipe(
  Command.withDescription("Package the t3 single-executable into a per-platform archive."),
  Command.withSubcommands([
    Command.make(
      "prepare-linux-libatomic",
      {
        from: Flag.String("from").pipe(
          Flag.withDescription(
            "A Linux-built t3 archive (.tar.gz), or a directory holding its lib/ folder.",
          ),
        ),
        outputDir: Flag.String("output-dir").pipe(
          Flag.withDescription(`Empty or new directory to use as ${LINUX_LIBATOMIC_DIR_ENV}.`),
        ),
      },
      prepareLinuxLibatomic,
    ).pipe(
      Command.withDescription(
        `Extract libatomic from a Linux build for packaging Linux archives on another host (${LINUX_LIBATOMIC_DIR_ENV}).`,
      ),
    ),
    Command.make(
      "await-notarization",
      { submissionFile: Flag.String("submission-file") },
      (input) => awaitCliNotarization(input.submissionFile),
    ).pipe(
      Command.withDescription(
        "Wait for a --notary-submission-file submission; fail unless Accepted.",
      ),
    ),
  ]),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Logger.layer([Logger.consolePretty()]),
        NodeServices.layer,
        Digest.layerWebCrypto,
      ),
    ),
    NodeRuntime.runMain,
  );
}
