// @effect-diagnostics nodeBuiltinImport:off - Overlay teardown needs identity checks and non-recursive rmdir.
import * as NodeFS from "node:fs";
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
  userMcpServers,
} from "@t3tools/provider-core/server/mcpSession";
import {
  OMP_T3_MCP_EXTENSION_FILENAME,
  OMP_T3_MCP_EXTENSION_SOURCE,
  T3_MCP_BEARER_ENV,
  T3_MCP_URL_ENV,
  T3_MCP_USER_SERVERS_ENV,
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

const OmpContextThreshold = Schema.Struct({
  thresholdTokens: Schema.Int,
  thresholdPercent: Schema.optionalKey(Schema.Int),
});
export type OmpContextThreshold = typeof OmpContextThreshold.Type;

const encodeContextOverlay = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      compaction: Schema.Struct({
        ...OmpContextThreshold.fields,
        modelThresholdsEnabled: Schema.Literal(false),
      }),
    }),
  ),
);

class OmpContextOverlayError extends Schema.TaggedError<
  OmpContextOverlayError,
  { readonly brand: unique symbol }
>()("OmpContextOverlayError", { directory: Schema.String, cause: Schema.Defect() }) {
  override get message() {
    return `Could not create OMP context overlay in '${this.directory}'.`;
  }
}

function matchesOverlayEntry(path: string, created: NodeFS.BigIntStats): boolean {
  const existing = NodeFS.lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return (
    created.ino !== 0n &&
    existing?.ino === created.ino &&
    existing.dev === created.dev &&
    existing.birthtimeNs === created.birthtimeNs
  );
}

export const materializeOmpContextPolicy = Effect.fn("materializeOmpContextPolicy")(function* (
  directory: string,
  threshold: OmpContextThreshold,
) {
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const contents = encodeContextOverlay({
    compaction: { ...threshold, modelThresholdsEnabled: false },
  });
  const failure = (cause: unknown) => new OmpContextOverlayError({ directory, cause });
  let fileInfo: NodeFS.BigIntStats | undefined;
  const created = yield* Effect.acquireRelease(
    Effect.try({
      try: () => {
        const parent = path.dirname(directory);
        const parentInfo = NodeFS.lstatSync(parent, { bigint: true });
        if (!parentInfo.isDirectory()) throw new Error("OMP overlay parent must be a directory.");

        const stateDir = NodeFS.realpathSync(parent);
        if (!matchesOverlayEntry(stateDir, parentInfo))
          throw new Error("OMP overlay parent changed during allocation.");

        const overlayDir = path.join(stateDir, path.basename(directory));
        NodeFS.mkdirSync(overlayDir, { mode: 0o700 });
        const directoryInfo = NodeFS.lstatSync(overlayDir, { bigint: true });
        if (!directoryInfo.isDirectory())
          throw new Error("OMP overlay directory changed during allocation.");

        return {
          overlayPath: path.join(overlayDir, "config.yml"),
          overlayDir,
          matchesDirectory: () =>
            matchesOverlayEntry(stateDir, parentInfo) &&
            matchesOverlayEntry(overlayDir, directoryInfo),
        };
      },
      catch: failure,
    }),
    ({ overlayPath, overlayDir, matchesDirectory }) =>
      Effect.try({
        try: () => {
          if (!matchesDirectory()) return;
          if (fileInfo !== undefined && matchesOverlayEntry(overlayPath, fileInfo))
            NodeFS.unlinkSync(overlayPath);
          if (matchesDirectory()) NodeFS.rmdirSync(overlayDir);
        },
        catch: failure,
      }).pipe(Effect.ignore),
  );
  yield* Effect.try({
    try: () => {
      if (!created.matchesDirectory())
        throw new Error("OMP overlay directory changed before write.");
      const fd = NodeFS.openSync(created.overlayPath, "wx", platform === "win32" ? 0o600 : 0o400);
      try {
        fileInfo = NodeFS.fstatSync(fd, { bigint: true });
        NodeFS.writeFileSync(fd, contents);
      } finally {
        NodeFS.closeSync(fd);
      }
    },
    catch: failure,
  });
  return created.overlayPath;
});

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
    "rpc-ui",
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
  delete environment[T3_MCP_USER_SERVERS_ENV];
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
            ...(userMcpServers(input.mcpSession).length === 0
              ? {}
              : {
                  [T3_MCP_USER_SERVERS_ENV]: JSON.stringify(
                    userMcpServers(input.mcpSession).map(({ name, url }) => ({ name, url })),
                  ),
                }),
          }
        : {}),
    },
  };
}
