// @effect-diagnostics nodeBuiltinImport:off -- Shared with the standalone launcher.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { parseUnambiguousJson } from "@t3tools/contracts/unambiguousJson";

import {
  SERVICE_CONVERSION_PHASES,
  type ServiceLayoutProof,
} from "./pendingServiceUpdateDecision.ts";
import type { SupportedLauncherProtocol } from "./serviceProtocol.ts";

export const LAUNCHER_GUARD_ARGS = ["__service-launcher", "--secret-store-capabilities"] as const;
export const RUNTIME_CAPABILITIES_ARGS = ["secrets-store", "capabilities", "--json"] as const;
export const SERVICE_PROBE_MAX_BYTES = 16_384;
export const SERVICE_CAPABILITIES_TIMEOUT_MS = 15_000;
export const SERVICE_PREFLIGHT_TIMEOUT_MS = 180_000;

export interface ServiceArtifactCommand {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly entryPath: string;
  readonly env?: NodeJS.ProcessEnv;
}

interface ProbeOutput {
  readonly stdout: string;
  readonly code: number | null;
  readonly stdoutInvalidUtf8?: boolean;
  readonly stdoutTruncated?: boolean;
}

function readProbeObject(result: ProbeOutput): Record<string, unknown> | undefined {
  const { stdout } = result;
  if (
    result.stdoutInvalidUtf8 ||
    result.stdoutTruncated ||
    Buffer.byteLength(stdout) > SERVICE_PROBE_MAX_BYTES
  )
    return undefined;
  const parsed = parseUnambiguousJson(stdout);
  return parsed.ok &&
    typeof parsed.value === "object" &&
    parsed.value !== null &&
    !Array.isArray(parsed.value)
    ? (parsed.value as Record<string, unknown>)
    : undefined;
}

export function readRuntimeCapabilities(result: ProbeOutput) {
  if (result.code !== 0) return { status: "missing" } as const;
  const record = readProbeObject(result);
  const versions: unknown = record?.secretStoreReadVersions;
  if (
    record === undefined ||
    Object.keys(record).length !== 1 ||
    !Array.isArray(versions) ||
    versions.length === 0 ||
    !versions.every((version) => Number.isSafeInteger(version) && version > 0) ||
    new Set(versions).size !== versions.length
  ) {
    return { status: "invalid" } as const;
  }
  return { status: "ready", versions: versions as ReadonlyArray<number> } as const;
}

export function runtimeCanReadSecretStore(
  capabilities: ReturnType<typeof readRuntimeCapabilities>,
  version: number,
) {
  return capabilities.status === "ready"
    ? capabilities.versions.includes(version)
    : capabilities.status === "missing" && version === 1;
}

type DatabasePreflightResult =
  | {
      readonly status: "ready";
      readonly version: string;
      readonly launcherProtocol: SupportedLauncherProtocol;
    }
  | { readonly status: "blocked"; readonly version: string; readonly reason: string };

export type ServicePreflightResult = DatabasePreflightResult & {
  readonly store?: ServiceLayoutProof;
};

function readServiceLayoutProof(value: unknown): ServiceLayoutProof | undefined {
  if (typeof value !== "object" || value === null || !("layout" in value)) return undefined;
  if (value.layout === "stable-sealed") {
    return Object.keys(value).length === 2 &&
      "keyId" in value &&
      typeof value.keyId === "string" &&
      /^[0-9a-f-]{36}$/.test(value.keyId)
      ? { layout: value.layout, keyId: value.keyId }
      : undefined;
  }
  if (Object.keys(value).length !== 1) return undefined;
  const layout = SERVICE_CONVERSION_PHASES.find((phase) => phase === value.layout);
  return layout === undefined
    ? value.layout === "unproved"
      ? { layout: "unproved" }
      : undefined
    : { layout };
}

export function readServicePreflightResult(
  result: ProbeOutput,
  launcherProtocol: SupportedLauncherProtocol,
  version: string,
  requireLayoutProof = false,
): ServicePreflightResult | undefined {
  if (result.code !== 0) return undefined;
  const record = readProbeObject(result);
  if (record?.version !== version || Object.keys(record).length !== (requireLayoutProof ? 4 : 3))
    return undefined;
  const store = requireLayoutProof ? readServiceLayoutProof(record.store) : undefined;
  if (requireLayoutProof && store === undefined) return undefined;
  const witness = store === undefined ? {} : { store };
  if (record.status === "ready" && record.launcherProtocol === launcherProtocol) {
    return { status: "ready", version, launcherProtocol, ...witness };
  }
  if (record.status === "blocked" && typeof record.reason === "string") {
    return { status: "blocked", version, reason: record.reason, ...witness };
  }
  return undefined;
}

export function servicePreflightArgs(input: {
  readonly databasePath: string;
  readonly stateDir: string;
  readonly launcherProtocol: SupportedLauncherProtocol;
  readonly supportsStateDir: boolean;
  readonly allowOwnedCleanup?: boolean;
  readonly liveDatabasePath?: string;
}): ReadonlyArray<string> {
  return [
    "__service-preflight",
    "--database-path",
    input.databasePath,
    "--launcher-protocol",
    String(input.launcherProtocol),
    ...(input.supportsStateDir ? ["--state-dir", input.stateDir] : []),
    ...(input.allowOwnedCleanup ? ["--allow-owned-cleanup"] : []),
    ...(input.liveDatabasePath === undefined
      ? []
      : ["--live-database-path", input.liveDatabasePath]),
  ];
}

export async function inspectServiceExecutable(entryPath: string) {
  const path = await NodeFSP.realpath(entryPath);
  const stat = await NodeFSP.stat(path, { bigint: true });
  if (!stat.isFile()) throw new Error("The service executable is not a regular file.");
  const identity = [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(":");
  return { path, identity };
}

export async function inspectPinnedServiceExecutable(paths: {
  readonly entryPath: string;
  readonly versionDir: string;
}) {
  if (!(await NodeFSP.lstat(paths.entryPath)).isFile()) {
    throw new Error("The runtime entry is not a regular file.");
  }
  const executable = await inspectServiceExecutable(paths.entryPath);
  const versionDir = await NodeFSP.realpath(paths.versionDir);
  if (executable.path !== NodePath.join(versionDir, NodePath.basename(paths.entryPath))) {
    throw new Error("The runtime entry redirects outside its pinned executable path.");
  }
  return executable;
}

export async function serviceExecutableMatches(
  entryPath: string,
  previous: Awaited<ReturnType<typeof inspectServiceExecutable>>,
): Promise<boolean> {
  const current = await inspectServiceExecutable(entryPath).catch(() => undefined);
  return current?.path === previous.path && current.identity === previous.identity;
}

export function abortServiceSubprocess(
  child: NodeChildProcess.ChildProcess,
  signal: AbortSignal | undefined,
): void {
  if (signal === undefined) return;
  const stop = () => child.kill("SIGKILL");
  signal.addEventListener("abort", stop, { once: true });
  child.once("close", () => signal.removeEventListener("abort", stop));
  if (signal.aborted) stop();
}

export async function runServiceArtifactProbe(
  artifact: ServiceArtifactCommand,
  args: ReadonlyArray<string>,
  timeout: number,
  signal?: AbortSignal,
  authorizeUpdate = false,
): Promise<ProbeOutput> {
  signal?.throwIfAborted();
  if (authorizeUpdate) {
    const [entry, ...childArgs] = [...artifact.args, ...args];
    if (entry === undefined) throw new Error("Missing service preflight entry.");
    return new Promise((resolve, reject) => {
      // Node forwards fork options to spawn, including windowsHide.
      const options: NodeChildProcess.ForkOptions &
        Pick<NodeChildProcess.SpawnOptions, "windowsHide"> = {
        execPath: artifact.command,
        execArgv: [],
        env: artifact.env,
        stdio: ["ignore", "pipe", "ignore", "ipc"],
        windowsHide: true,
      };
      const child = NodeChildProcess.fork(entry, childArgs, options);
      const chunks: Buffer[] = [];
      let size = 0;
      const timeoutSignal = AbortSignal.timeout(timeout);
      abortServiceSubprocess(
        child,
        signal === undefined ? timeoutSignal : AbortSignal.any([signal, timeoutSignal]),
      );
      child.stdout?.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > SERVICE_PROBE_MAX_BYTES) child.kill("SIGKILL");
        else chunks.push(chunk);
      });
      child.once("error", reject);
      child.once("close", (code) => {
        try {
          resolve({
            code,
            stdout: new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
          });
        } catch (cause) {
          reject(cause);
        }
      });
    });
  }
  return new Promise((resolve, reject) => {
    let output:
      | { readonly error: NodeChildProcess.ExecFileException | null; readonly stdout: Buffer }
      | undefined;
    const child = NodeChildProcess.execFile(
      artifact.command,
      [...artifact.args, ...args],
      {
        env: artifact.env,
        timeout,
        maxBuffer: SERVICE_PROBE_MAX_BYTES,
        encoding: "buffer",
        killSignal: "SIGKILL",
        windowsHide: true,
      },
      (error, stdout) => {
        output = { error, stdout };
      },
    );
    abortServiceSubprocess(child, signal);
    child.once("close", () => {
      if (output === undefined) {
        reject(new Error("Service preflight ended without a result."));
        return;
      }
      if (output.error !== null) {
        if (typeof output.error.code === "number") resolve({ stdout: "", code: output.error.code });
        else reject(output.error);
        return;
      }
      try {
        resolve({
          stdout: new TextDecoder("utf-8", { fatal: true }).decode(output.stdout),
          code: 0,
        });
      } catch (cause) {
        reject(cause);
      }
    });
  });
}

export function readLauncherGuard(result: ProbeOutput) {
  if (result.code !== 0) return undefined;
  const record = readProbeObject(result);
  return record !== undefined &&
    Object.keys(record).length === 2 &&
    (record.secretStoreGuard === 1 || record.secretStoreGuard === 2) &&
    typeof record.executablePath === "string"
    ? { path: record.executablePath, version: record.secretStoreGuard }
    : undefined;
}

export async function serviceExecutableDigest(path: string): Promise<string> {
  const digest = NodeCrypto.createHash("sha256");
  for await (const chunk of NodeFS.createReadStream(path)) digest.update(chunk);
  return digest.digest("hex");
}
