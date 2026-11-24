// @effect-diagnostics nodeBuiltinImport:off - Process-lifetime owner UUID, path helper, and non-recursive rmdir for safe policy overlay cleanup.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { OrchestrationV2UserInputQuestion } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { tokenizeCliArgs } from "@t3tools/shared/cliArgs";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  T3_LINKED_ENVIRONMENTS_ENV,
  type McpProviderSessionConfig,
} from "@t3tools/provider-core/server/mcpSession";
import { signalProcessGroup } from "@t3tools/provider-core/server/processGroup";
import {
  OMP_T3_MCP_EXTENSION_FILENAME,
  OMP_T3_MCP_EXTENSION_SOURCE,
  T3_MCP_BEARER_ENV,
  T3_MCP_URL_ENV,
  T3_OMP_RUNTIME_MODE_ENV,
  T3_OMP_MCP_EXTENSION_PATH_ENV,
} from "./mcpExtensionSource.ts";

const OMP_FORM_BRIDGE_ENV = "T3CODE_OMP_FORM_BRIDGE";
// The form handler and renderer ship with this question field.
export const supportsOmpFormBridge = Object.hasOwn(
  OrchestrationV2UserInputQuestion.fields,
  "formField",
);

const RESERVED_OMP_LAUNCH_ARGUMENTS = new Set([
  "--restore",
  "--from-claude",
  "--from-codex",
  "--goal",
  "--alias",
  "--cwd",
  "--continue",
  "-c",
  "--export",
  "--fork",
  "--help",
  "-h",
  "--list-models",
  "--mode",
  "--no-session",
  "--print",
  "-p",
  "--resume",
  "-r",
  "--session",
  "--session-id",
  "--version",
  "-v",
]);

export const OMP_ARGUMENTS_WITH_VALUES = new Set([
  "--api-key",
  "--append-system-prompt",
  "--exclude-tools",
  "-xt",
  "--extension",
  "-e",
  "--model",
  "--models",
  "--name",
  "-n",
  "--prompt-template",
  "--provider",
  "--profile",
  "--plugin-dir",
  "--config",
  "--session-dir",
  "--skills",
  "--system-prompt",
  "--theme",
  "--thinking",
  "--tools",
  "-t",
  "--tui-mode",
  "--use-theme",
]);

const OMP_ARGUMENTS_WITHOUT_VALUES = new Set([
  "--approve",
  "-a",
  "--no-approve",
  "-na",
  "--no-builtin-tools",
  "-nbt",
  "--no-context-files",
  "-nc",
  "--no-extensions",
  "-ne",
  "--no-prompt-templates",
  "-np",
  "--no-skills",
  "-ns",
  "--no-themes",
  "--no-tools",
  "-nt",
  "--verbose",
]);

export type OmpLaunchArgsResolution =
  | { readonly ok: true; readonly args: ReadonlyArray<string> }
  | { readonly ok: false; readonly message: string };

function reservedOmpArgument(arg: string): string | undefined {
  for (const reserved of RESERVED_OMP_LAUNCH_ARGUMENTS) {
    if (arg === reserved || (reserved.startsWith("--") && arg.startsWith(`${reserved}=`))) {
      return reserved;
    }
  }
  return undefined;
}

function normalizeOmpBuiltInEqualsArguments(args: ReadonlyArray<string>): ReadonlyArray<string> {
  return args.flatMap((arg) => {
    const equalsIndex = arg.indexOf("=");
    if (equalsIndex <= 0) return [arg];
    const option = arg.slice(0, equalsIndex);
    return OMP_ARGUMENTS_WITH_VALUES.has(option) ? [option, arg.slice(equalsIndex + 1)] : [arg];
  });
}

export function resolveOmpLaunchArgs(launchArgs: string): OmpLaunchArgsResolution {
  // Omp treats equals-form tokens as extension flags; split only known built-ins.
  const args = normalizeOmpBuiltInEqualsArguments(tokenizeCliArgs(launchArgs));
  let hasProvider = false;
  let hasModel = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) continue;
    const reserved = reservedOmpArgument(arg);
    if (reserved !== undefined) {
      return {
        ok: false,
        message: `Omp launch argument '${reserved}' is controlled by T3 Code and cannot be overridden.`,
      };
    }
    if (arg === "--") {
      return {
        ok: false,
        message: "Omp launch arguments cannot include positional prompts.",
      };
    }
    if (OMP_ARGUMENTS_WITH_VALUES.has(arg)) {
      const value = args[index + 1];
      if (value === undefined) {
        return { ok: false, message: `Omp launch argument '${arg}' requires a value.` };
      }
      if (arg === "--provider") hasProvider = true;
      if (arg === "--model") hasModel = true;
      index += 1;
      continue;
    }
    if (OMP_ARGUMENTS_WITHOUT_VALUES.has(arg) || (arg.startsWith("--") && arg.includes("="))) {
      continue;
    }
    if (arg.startsWith("--")) {
      // Arbitrary extension flags may consume one following non-flag token.
      if (
        args[index + 1] !== undefined &&
        !args[index + 1]!.startsWith("-") &&
        !args[index + 1]!.startsWith("@")
      ) {
        index += 1;
      }
      continue;
    }
    if (arg.startsWith("-")) {
      return { ok: false, message: `Omp launch argument '${arg}' is not supported by T3 Code.` };
    }
    return {
      ok: false,
      message: `Omp launch arguments cannot include positional prompt '${arg}'.`,
    };
  }
  if (hasProvider && !hasModel) {
    return { ok: false, message: "Omp launch argument '--provider' requires '--model'." };
  }
  return { ok: true, args };
}

function bearerTokenFromAuthorizationHeader(header: string): string {
  return header.startsWith("Bearer ") ? header.slice("Bearer ".length) : header;
}

function normalizedOmpPath(value: string): string {
  return value.replace(/\\/g, "/").replace(/\/+$/, "");
}

function hasExplicitExtension(args: ReadonlyArray<string>, extensionPath: string): boolean {
  const wanted = normalizedOmpPath(extensionPath);
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg !== "--extension" && arg !== "-e") continue;
    const configured = args[index + 1];
    if (configured !== undefined && normalizedOmpPath(configured) === wanted) return true;
    index += 1;
  }
  return false;
}

function withoutExplicitExtensions(args: ReadonlyArray<string>): ReadonlyArray<string> {
  const filtered: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) continue;
    if (arg === "--extension" || arg === "-e" || arg === "--plugin-dir") {
      index += 1;
      continue;
    }
    if (arg.startsWith("--extension=") || arg.startsWith("-e=") || arg.startsWith("--plugin-dir="))
      continue;
    filtered.push(arg);
  }
  return filtered;
}

function withoutToolSelectionArgs(args: ReadonlyArray<string>): ReadonlyArray<string> {
  const filtered: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) continue;
    if (arg === "--tools" || arg === "-t" || arg === "--exclude-tools" || arg === "-xt") {
      index += 1;
      continue;
    }
    if (
      arg === "--no-tools" ||
      arg === "-nt" ||
      arg === "--no-builtin-tools" ||
      arg === "-nbt" ||
      arg.startsWith("--tools=") ||
      arg.startsWith("-t=") ||
      arg.startsWith("--exclude-tools=") ||
      arg.startsWith("-xt=")
    ) {
      continue;
    }
    filtered.push(arg);
  }
  return filtered;
}

function ompT3McpExtensionDestPath(cacheDir: string): string {
  return `${cacheDir.replace(/\\/g, "/")}/${OMP_T3_MCP_EXTENSION_FILENAME}`;
}

export const materializeOmpT3McpExtension = Effect.fn("materializeOmpT3McpExtension")(function* (
  cacheDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(cacheDir, { recursive: true });
  const dest = ompT3McpExtensionDestPath(cacheDir);
  const existing = yield* fs.readFileString(dest).pipe(Effect.orElseSucceed(() => ""));
  if (existing !== OMP_T3_MCP_EXTENSION_SOURCE) {
    // Concurrent omp launches read this file: stage it in a per-call directory
    // and rename so readers and other writers never see a partial file.
    yield* Effect.scoped(
      Effect.gen(function* () {
        const stagingDir = yield* fs.makeTempDirectoryScoped({ directory: cacheDir });
        const staging = `${stagingDir.replace(/\\/g, "/")}/${OMP_T3_MCP_EXTENSION_FILENAME}`;
        yield* fs.writeFileString(staging, OMP_T3_MCP_EXTENSION_SOURCE);
        yield* fs.rename(staging, dest).pipe(Effect.retry({ times: 3 }));
      }),
    );
  }
  return dest;
});

const encodeContextOverlay = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      compaction: Schema.Struct({
        thresholdTokens: Schema.Int,
        modelThresholdsEnabled: Schema.Literal(false),
      }),
    }),
  ),
);

const encodeContextProbeOverlay = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      compaction: Schema.Struct({
        modelThresholdsEnabled: Schema.Literal(false),
      }),
    }),
  ),
);

const OMP_CONTEXT_POLICY_DIR_PREFIX = "omp-policy-";
const OMP_CONTEXT_POLICY_OVERLAY_DIR_NAME = "omp-policy-overlays";
const OMP_CONTEXT_POLICY_OVERLAY_FILE = "config.yml";
const OMP_CONTEXT_POLICY_OWNER_FILE = "owner.json";
const OMP_CONTEXT_POLICY_OWNER_STAGING_FILE = "owner.json.tmp";
const OMP_CONTEXT_POLICY_EXPECTED_FILES: ReadonlySet<string> = new Set([
  OMP_CONTEXT_POLICY_OVERLAY_FILE,
  OMP_CONTEXT_POLICY_OWNER_FILE,
  OMP_CONTEXT_POLICY_OWNER_STAGING_FILE,
]);

export function ompContextPolicyOverlayDir(stateDir: string): string {
  return NodePath.join(stateDir, OMP_CONTEXT_POLICY_OVERLAY_DIR_NAME);
}

const PositivePid = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
);

const OmpContextPolicyOwnerRecord = Schema.Struct({
  version: Schema.Literal(1),
  kind: Schema.Literal("omp-context-policy-overlay"),
  entryName: Schema.String.check(Schema.isMinLength(1)),
  ownerPid: PositivePid,
  ownerInstanceId: Schema.String.check(Schema.isMinLength(1)),
  childPid: Schema.NullOr(PositivePid),
});
type OmpContextPolicyOwnerRecord = typeof OmpContextPolicyOwnerRecord.Type;

const OmpContextPolicyOwnerJson = Schema.fromJsonString(OmpContextPolicyOwnerRecord);
const encodeOmpContextPolicyOwner = Schema.encodeSync(OmpContextPolicyOwnerJson);
const decodeOmpContextPolicyOwner = Schema.decodeUnknownSync(OmpContextPolicyOwnerJson);

const PROCESS_OMP_POLICY_OWNER_ID = NodeCrypto.randomUUID();

function parseOmpContextPolicyOwner(raw: string): OmpContextPolicyOwnerRecord | undefined {
  try {
    return decodeOmpContextPolicyOwner(raw);
  } catch {
    return undefined;
  }
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
}

function isProcessGroupAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    signalProcessGroup(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
}

export interface MaterializeOmpContextPolicyOptions {
  readonly ownerPid?: number;
  readonly ownerInstanceId?: string;
  readonly childPid?: number | null;
}

export interface MaterializedOmpContextPolicy {
  readonly overlayPath: string;
  readonly directory: string;
  readonly recordChildPid: (pid: number) => Effect.Effect<void>;
}

const materializeOmpConfigOverlay = Effect.fn("materializeOmpConfigOverlay")(function* (
  cacheDir: string,
  contents: string,
  options?: MaterializeOmpContextPolicyOptions,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  yield* fs.makeDirectory(cacheDir, { recursive: true });
  const directory = yield* fs.makeTempDirectoryScoped({
    directory: cacheDir,
    prefix: OMP_CONTEXT_POLICY_DIR_PREFIX,
  });
  const entryName = path.basename(directory);
  const ownerPath = path.join(directory, OMP_CONTEXT_POLICY_OWNER_FILE);
  const ownerStagingPath = path.join(directory, OMP_CONTEXT_POLICY_OWNER_STAGING_FILE);
  const ownerRecord: OmpContextPolicyOwnerRecord = {
    version: 1,
    kind: "omp-context-policy-overlay",
    entryName,
    ownerPid: options?.ownerPid ?? process.pid,
    ownerInstanceId: options?.ownerInstanceId ?? PROCESS_OMP_POLICY_OWNER_ID,
    childPid: options?.childPid ?? null,
  };
  yield* fs.writeFileString(
    ownerPath,
    encodeOmpContextPolicyOwner(ownerRecord),
    platform === "win32" ? { flag: "wx" } : { flag: "wx", mode: 0o600 },
  );
  const overlayPath = path.join(directory, OMP_CONTEXT_POLICY_OVERLAY_FILE);
  yield* fs.writeFileString(
    overlayPath,
    contents,
    platform === "win32" ? { flag: "wx" } : { flag: "wx", mode: 0o400 },
  );
  const recordChildPid = (pid: number) =>
    !Number.isInteger(pid) || pid <= 0
      ? Effect.void
      : Effect.gen(function* () {
          const updated: OmpContextPolicyOwnerRecord = { ...ownerRecord, childPid: pid };
          yield* fs.writeFileString(
            ownerStagingPath,
            encodeOmpContextPolicyOwner(updated),
            platform === "win32" ? undefined : { mode: 0o600 },
          );
          yield* fs.rename(ownerStagingPath, ownerPath);
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Failed to record OMP policy overlay child PID.", {
              directory,
              pid,
              cause,
            }),
          ),
        );
  return { overlayPath, directory, recordChildPid };
});

export const materializeOmpContextPolicy = Effect.fn("materializeOmpContextPolicy")(function* (
  cacheDir: string,
  atTokens: number,
  options?: MaterializeOmpContextPolicyOptions,
) {
  return yield* materializeOmpConfigOverlay(
    cacheDir,
    encodeContextOverlay({
      compaction: { thresholdTokens: atTokens, modelThresholdsEnabled: false },
    }),
    options,
  );
});

export const materializeOmpContextPolicyProbe = Effect.fn("materializeOmpContextPolicyProbe")(
  function* (cacheDir: string, options?: MaterializeOmpContextPolicyOptions) {
    return yield* materializeOmpConfigOverlay(
      cacheDir,
      encodeContextProbeOverlay({
        compaction: { modelThresholdsEnabled: false },
      }),
      options,
    );
  },
);

export interface SweepOmpContextPolicyOptions {
  readonly currentOwnerInstanceId?: string;
  readonly currentPid?: number;
  readonly isPidAlive?: (pid: number) => boolean;
}

export const sweepStaleOmpContextPolicyOverlays = Effect.fn("sweepStaleOmpContextPolicyOverlays")(
  function* (cacheDir: string, options?: SweepOmpContextPolicyOptions) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    const currentOwnerInstanceId = options?.currentOwnerInstanceId ?? PROCESS_OMP_POLICY_OWNER_ID;
    const currentPid = options?.currentPid ?? process.pid;
    const isPidAlive = options?.isPidAlive ?? defaultIsPidAlive;
    const entries = yield* fs.readDirectory(cacheDir).pipe(Effect.orElseSucceed(() => []));
    let deleted = 0;
    for (const entry of entries) {
      if (!entry.startsWith(OMP_CONTEXT_POLICY_DIR_PREFIX)) continue;
      const candidate = path.join(cacheDir, entry);
      const stat = yield* fs.lstat(candidate).pipe(Effect.orElseSucceed(() => undefined));
      if (stat?.type !== "Directory") continue;

      const children = yield* fs
        .readDirectory(candidate)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (
        children === undefined ||
        !children.includes(OMP_CONTEXT_POLICY_OWNER_FILE) ||
        children.some((name) => !OMP_CONTEXT_POLICY_EXPECTED_FILES.has(name))
      ) {
        continue;
      }

      // Every entry inside a policy directory must be a regular file; never follow symlinks.
      let allRegularFiles = true;
      const regularFiles = new Set<string>();
      for (const name of children) {
        const fileStat = yield* fs
          .lstat(path.join(candidate, name))
          .pipe(Effect.orElseSucceed(() => undefined));
        if (fileStat?.type !== "File") {
          allRegularFiles = false;
          break;
        }
        regularFiles.add(name);
      }
      if (!allRegularFiles) continue;

      const ownerPath = path.join(candidate, OMP_CONTEXT_POLICY_OWNER_FILE);
      const rawOwner = yield* fs
        .readFileString(ownerPath)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (rawOwner === undefined) continue;
      const owner = parseOmpContextPolicyOwner(rawOwner);
      if (owner === undefined || owner.entryName !== entry) continue;

      const ownerAlive =
        owner.ownerInstanceId === currentOwnerInstanceId ||
        (!(owner.ownerPid === 1 && currentPid === 1) && isPidAlive(owner.ownerPid));
      if (ownerAlive) continue;

      const childAlive =
        owner.childPid !== null &&
        (isPidAlive(owner.childPid) ||
          (options?.isPidAlive === undefined &&
            platform !== "win32" &&
            isProcessGroupAlive(owner.childPid)));
      if (childAlive) continue;

      // Remove expected regular files individually (owner.json last) without recursive deletion.
      const deleteOrder = [
        OMP_CONTEXT_POLICY_OVERLAY_FILE,
        OMP_CONTEXT_POLICY_OWNER_STAGING_FILE,
        OMP_CONTEXT_POLICY_OWNER_FILE,
      ].filter((name) => regularFiles.has(name));
      let filesRemoved = true;
      for (const name of deleteOrder) {
        const filePath = path.join(candidate, name);
        const latestStat = yield* fs.lstat(filePath).pipe(Effect.orElseSucceed(() => undefined));
        if (latestStat === undefined) continue;
        if (latestStat.type !== "File") {
          filesRemoved = false;
          break;
        }
        // Only clear the read-only attribute on Windows after re-confirming a non-symlink file.
        if (platform === "win32") {
          yield* fs.chmod(filePath, 0o600).pipe(Effect.ignore);
        }
        const unlinked = yield* fs.remove(filePath).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
        if (!unlinked) {
          filesRemoved = false;
          break;
        }
      }
      if (!filesRemoved) continue;

      // Non-recursive rmdir refuses to delete if any unexpected entry appeared concurrently.
      const removedDir = yield* Effect.tryPromise({
        try: () => NodeFSP.rmdir(candidate),
        catch: () => false,
      }).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      if (removedDir) deleted += 1;
    }
    return { deleted };
  },
);

const OmpLibraryInput = Schema.Struct({
  harness: Schema.Literal("omp"),
  pluginDirs: Schema.Array(Schema.String.check(Schema.isPattern(/^\//))),
});

const decodeOmpLibrary = Schema.decodeUnknownSync(OmpLibraryInput);

// Structural until the shared session boundary supplies the server-only Library union.
export function ompSessionLibrary(policy: object): typeof OmpLibraryInput.Type | undefined {
  if (!("library" in policy) || policy.library === undefined) return undefined;
  const library = decodeOmpLibrary(policy.library);
  return { harness: "omp", pluginDirs: [...library.pluginDirs] };
}

export function buildOmpRpcLaunch(input: {
  readonly launchArgs: ReadonlyArray<string>;
  readonly environment: NodeJS.ProcessEnv;
  readonly mcpSession: McpProviderSessionConfig | undefined;
  readonly extensionPath: string | undefined;
  readonly sessionPath?: string | undefined;
  readonly ephemeral?: boolean;
  readonly headless?: boolean;
  readonly disableExtensions?: boolean;
  readonly disableTools?: boolean;
  readonly runtimeMode?: "approval-required" | "auto-accept-edits" | "auto" | "full-access";
  readonly library?: typeof OmpLibraryInput.Type;
}): {
  readonly args: ReadonlyArray<string>;
  readonly env: NodeJS.ProcessEnv;
} {
  const hasT3Extension = input.disableExtensions !== true && input.extensionPath !== undefined;
  const hasT3Mcp = hasT3Extension && input.mcpSession !== undefined;
  const extensionSafeArgs =
    input.disableExtensions === true
      ? withoutExplicitExtensions(input.launchArgs)
      : input.launchArgs;
  const launchArgs =
    input.disableTools === true ? withoutToolSelectionArgs(extensionSafeArgs) : extensionSafeArgs;
  const args = [
    "--mode",
    input.headless === true ? "rpc" : "rpc-ui",
    ...(input.headless === true ? ["--no-ui"] : []),
    ...(input.ephemeral === true
      ? ["--no-session"]
      : input.sessionPath !== undefined
        ? ["--resume", input.sessionPath]
        : []),
    ...launchArgs,
    ...(input.disableExtensions === true
      ? []
      : (input.library?.pluginDirs ?? []).flatMap((directory) => ["--plugin-dir", directory])),
    "--no-title",
    "--no-lsp",
    // Restrictions must follow launch args so user flags cannot re-enable unattended tools/extensions.
    ...(input.disableExtensions === true ? ["--no-extensions"] : []),
    ...(input.disableTools === true ? ["--no-tools"] : []),
  ];
  if (
    hasT3Extension &&
    input.extensionPath !== undefined &&
    !hasExplicitExtension(args, input.extensionPath)
  ) {
    args.push("--extension", input.extensionPath);
  }
  const environment = { ...input.environment };
  // MCP credentials belong to this T3 session; discard inherited server/parent credentials.
  delete environment[T3_LINKED_ENVIRONMENTS_ENV];
  delete environment[T3_MCP_URL_ENV];
  delete environment[T3_MCP_BEARER_ENV];
  delete environment[T3_OMP_MCP_EXTENSION_PATH_ENV];
  delete environment[OMP_FORM_BRIDGE_ENV];

  return {
    args,
    env: {
      ...environment,
      ...(supportsOmpFormBridge ? { [OMP_FORM_BRIDGE_ENV]: "1" } : {}),
      ...(hasT3Extension && input.extensionPath !== undefined
        ? { [T3_OMP_MCP_EXTENSION_PATH_ENV]: input.extensionPath }
        : {}),
      ...(hasT3Extension && input.runtimeMode !== undefined
        ? {
            [T3_OMP_RUNTIME_MODE_ENV]:
              input.runtimeMode === "auto" ? "approval-required" : input.runtimeMode,
          }
        : {}),
      ...(hasT3Mcp && input.mcpSession !== undefined
        ? {
            [T3_LINKED_ENVIRONMENTS_ENV]: String(
              input.mcpSession.linkedEnvironmentsEnabled === true,
            ),
            [T3_MCP_URL_ENV]: input.mcpSession.endpoint,
            [T3_MCP_BEARER_ENV]: bearerTokenFromAuthorizationHeader(
              input.mcpSession.authorizationHeader,
            ),
          }
        : {}),
    },
  };
}
