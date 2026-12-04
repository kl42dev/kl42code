#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off -- the offline builder materializes Node package trees and invokes the supplied executable.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { fromYaml } from "@t3tools/shared/schemaYaml";
import * as esbuild from "esbuild";
import * as Effect from "effect/Effect";
import * as Digest from "effect/crypto/Digest";
import * as Schema from "effect/Schema";

import rootPackage from "../package.json" with { type: "json" };
import pin from "../packages/provider-pi-durable/runtime/pin.json" with { type: "json" };
import {
  captureRuntimeFiles,
  encodeRuntimeManifest,
  HOST_FILE,
  isMissing,
  isSafeRuntimePath,
  isTarget,
  LINUX_LIBATOMIC_FILE,
  MANIFEST_FILE,
  matchesNativeTarget,
  nativeKind,
  NODE_FILE,
  runtimeTarget,
  sha256,
  type Manifest,
  type Target,
  verifyRuntimeTree,
} from "../packages/provider-pi-durable/runtime/format.ts";
import { readPreparedLibatomic } from "./build-cli-archive.ts";

const repoRoot = NodePath.resolve(import.meta.dirname, "..");
const providerDir = "packages/provider-pi-durable";
const libraryName = "@earendil-works/pi-durable";
const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

const Versions = Schema.Record(Schema.String, Schema.String);
const Snapshot = Schema.Struct({
  dependencies: Schema.optionalKey(Versions),
  optionalDependencies: Schema.optionalKey(Versions),
});
const Package = Schema.Struct({
  resolution: Schema.Struct({ integrity: Schema.optionalKey(Schema.String) }),
  os: Schema.optionalKey(Schema.Array(Schema.String)),
  cpu: Schema.optionalKey(Schema.Array(Schema.String)),
});
const ImporterDependencies = Schema.Record(
  Schema.String,
  Schema.Struct({ version: Schema.String }),
);
const Lock = Schema.Struct({
  importers: Schema.Record(
    Schema.String,
    Schema.Struct({
      dependencies: Schema.optionalKey(ImporterDependencies),
      devDependencies: Schema.optionalKey(ImporterDependencies),
    }),
  ),
  packages: Schema.Record(Schema.String, Package),
  snapshots: Schema.Record(Schema.String, Snapshot),
});
const decodeLock = Schema.decodeUnknownSync(fromYaml(Lock));

interface Dependency {
  readonly name: string;
  readonly version: string;
  readonly snapshot: string;
  readonly integrity: string;
  readonly directory: string;
  readonly edges: Map<string, string>;
}

function supports(field: ReadonlyArray<string> | undefined, target: string) {
  if (field === undefined) return true;
  const allowed = field.filter((value) => !value.startsWith("!"));
  return !field.includes(`!${target}`) && (allowed.length === 0 || allowed.includes(target));
}

async function readDependencies(target: Target) {
  const text = await NodeFSP.readFile(NodePath.join(repoRoot, "pnpm-lock.yaml"), "utf8");
  // pnpm 12 stores its toolchain lock in the first YAML document.
  const lock = decodeLock(text.split(/^---\r?$/m).at(-1));
  const importer = lock.importers[providerDir];
  const graph = new Map<string, Dependency>();
  const [os, arch] = target.split("-") as [string, string];

  async function resolve(name: string, ref: string, importer: string) {
    const snapshot = `${name}@${ref}`;
    const version = ref.split("(")[0];
    const record = lock.snapshots[snapshot];
    const pkg = lock.packages[`${name}@${version}`];
    if (graph.has(snapshot)) return snapshot;
    if (!version || !record || !pkg?.resolution.integrity) {
      throw new Error(`Missing an exact lockfile pin for ${snapshot}`);
    }
    if (!supports(pkg.os, os) || !supports(pkg.cpu, arch)) return undefined;
    let manifestPath: string | undefined;
    try {
      manifestPath = NodeModule.findPackageJSON(name, NodeURL.pathToFileURL(importer));
    } catch {
      throw new Error(
        `Missing installed ${snapshot} for ${target}. Install the frozen dependencies for that target offline.`,
      );
    }
    if (!manifestPath) throw new Error(`Missing package manifest for ${snapshot}`);
    const realManifest = await NodeFSP.realpath(manifestPath);
    const installed = JSON.parse(await NodeFSP.readFile(realManifest, "utf8"));
    if (installed.name !== name || installed.version !== version) {
      throw new Error(`Installed dependencies disagree with the lockfile for ${snapshot}`);
    }
    const edges = new Map<string, string>();
    graph.set(snapshot, {
      name,
      version,
      snapshot,
      integrity: pkg.resolution.integrity,
      directory: NodePath.dirname(realManifest),
      edges,
    });
    for (const [dependency, version] of Object.entries({
      ...record.dependencies,
      ...record.optionalDependencies,
    })) {
      const found = await resolve(dependency, version, realManifest);
      if (found !== undefined) {
        edges.set(dependency, found);
      } else if (record.dependencies?.[dependency] !== undefined) {
        throw new Error(`Required dependency ${dependency} does not support ${target}`);
      }
    }
    return snapshot;
  }

  const parent = NodePath.join(repoRoot, providerDir, "package.json");
  const library = importer?.devDependencies?.[libraryName];
  const effect = importer?.dependencies?.effect;
  if (!library || !effect) throw new Error("Missing Pi Durable workspace pins");
  const root = await resolve(libraryName, library.version, parent);
  const vendor = new Map(graph);
  const effectPin = await resolve("effect", effect.version, parent);
  if (!root || !effectPin) throw new Error("Missing Pi Durable and Effect runtime dependencies");
  const bundled = new Map<string, Dependency>();
  const collectBundled = (id: string) => {
    if (bundled.has(id)) return;
    const dependency = graph.get(id)!;
    bundled.set(id, dependency);
    for (const child of dependency.edges.values()) collectBundled(child);
  };
  collectBundled(effectPin);
  for (const [name, version] of Object.entries(pin.libraries)) {
    const id = name === libraryName ? root : vendor.get(root)?.edges.get(name);
    if (!id || vendor.get(id)?.version !== version) {
      throw new Error(`The installed ${name} does not match the Pi Durable runtime pin`);
    }
  }
  return { root, vendor, bundled };
}

const nonRuntimeDirectories = new Set([
  "doc",
  "docs",
  "documentation",
  "test",
  "tests",
  "__test__",
  "__tests__",
  "example",
  "examples",
  "fixture",
  "fixtures",
  "__fixtures__",
]);

function isLicenseOrNotice(path: string) {
  return /(?:^|[/._-])(?:licen[cs]es?|notices?|copying)(?:[/._-]|$)/i.test(path);
}

function isNonRuntimeFile(name: string) {
  return (
    /\.(?:map|[cm]?ts|tsx|tsbuildinfo|md|mdx|markdown|rst|adoc)$/i.test(name) ||
    /\.(?:test|spec)\.[cm]?jsx?$/i.test(name) ||
    /^(?:readme|changelog|changes|history|contributing)(?:[._-]|$)/i.test(name)
  );
}

async function copyPackage(
  directory: string,
  destination: string,
  dependency: Dependency,
  target: Target,
) {
  const typeOnly = dependency.name.startsWith("@types/");
  const packageDestination = typeOnly
    ? `licenses/${dependency.name.replaceAll("/", "+")}@${dependency.version}`
    : destination;
  async function visit(relative: string, noticesOnly: boolean) {
    for (const entry of await NodeFSP.readdir(NodePath.join(dependency.directory, relative), {
      withFileTypes: true,
    })) {
      const withinPackage = relative === "" ? entry.name : `${relative}/${entry.name}`;
      if (
        entry.name === "node_modules" ||
        // Package managers interpret these files as filters.
        [".npmignore", ".gitignore", ".npmrc"].includes(entry.name) ||
        (relative === "prebuilds" && entry.isDirectory() && entry.name !== target) ||
        // esbuild's install cache may contain a copy of the build host's executable.
        (dependency.name === "esbuild" &&
          (withinPackage === "bin" || withinPackage.startsWith("lib/downloaded-")))
      )
        continue;
      if (entry.isDirectory()) {
        await visit(
          withinPackage,
          noticesOnly || nonRuntimeDirectories.has(entry.name.toLowerCase()),
        );
        continue;
      }
      if (!isLicenseOrNotice(withinPackage) && (noticesOnly || isNonRuntimeFile(entry.name)))
        continue;
      if (!isSafeRuntimePath(withinPackage)) throw new Error("Unsafe path in a Pi Durable package");
      if (!entry.isFile()) {
        throw new Error("Unexpected link or special file in a Pi Durable package");
      }
      const runtimePath = `${packageDestination}/${withinPackage}`;
      const output = NodePath.join(directory, runtimePath);
      await NodeFSP.mkdir(NodePath.dirname(output), { recursive: true, mode: 0o755 });
      await NodeFSP.copyFile(NodePath.join(dependency.directory, withinPackage), output);
      await NodeFSP.chmod(output, nativeKind(runtimePath) === "program" ? 0o755 : 0o644);
    }
  }
  await visit("", typeOnly);
}

async function stageDependencies(
  output: string,
  target: Target,
  root: string,
  graph: Map<string, Dependency>,
) {
  const hoisted = new Map<string, string>();
  const queue = new Set([root]);
  for (const id of queue) {
    const dependency = graph.get(id);
    if (!dependency) throw new Error("Missing a Pi Durable dependency");
    if (!hoisted.has(dependency.name)) hoisted.set(dependency.name, id);
    for (const child of dependency.edges.values()) queue.add(child);
  }

  async function place(
    modules: string,
    entries: Map<string, string>,
    inherited: Map<string, string>,
  ) {
    const visible = new Map([...inherited, ...entries]);
    for (const [name, id] of entries) {
      const dependency = graph.get(id)!;
      const destination = `${modules}/${name}`;
      await copyPackage(output, destination, dependency, target);
      const nested = new Map(
        [...dependency.edges].filter(([name, child]) => visible.get(name) !== child),
      );
      if (nested.size > 0) await place(`${destination}/node_modules`, nested, visible);
    }
  }
  await place("node_modules", hoisted, new Map());
}

interface BuildInput {
  readonly target: Target;
  readonly nodeBinary: string;
  readonly nodeSha256: string;
  readonly nodeLicense: string;
  readonly linuxLibatomicDir?: string;
  readonly outputDir: string;
}

export async function buildPiDurableRuntime(input: BuildInput) {
  if (!input.nodeBinary || !/^[a-f0-9]{64}$/.test(input.nodeSha256)) {
    throw new Error("The Node binary and its SHA-256 are required");
  }
  const nodeBinary = NodePath.resolve(input.nodeBinary);
  const nodeInfo = await NodeFSP.lstat(nodeBinary).catch((error: unknown) => {
    if (isMissing(error)) throw new Error("The supplied Node binary is missing");
    throw error;
  });
  if (!nodeInfo.isFile()) throw new Error("The Node input must be a regular file");
  const node = await NodeFSP.readFile(nodeBinary);
  if (sha256(node) !== input.nodeSha256) throw new Error("The Node binary SHA-256 does not match");
  if (!matchesNativeTarget(node.subarray(0, 20), input.target, "program")) {
    throw new Error(`The Node binary does not match ${input.target}`);
  }
  if (!input.nodeLicense) throw new Error("Supply the LICENSE from the matching Node distribution");
  if (pin.node !== rootPackage.engines.node) {
    throw new Error("Update the Pi Durable runtime pin for the current Node version");
  }

  const output = NodePath.resolve(input.outputDir);
  await NodeFSP.mkdir(NodePath.dirname(output), { recursive: true, mode: 0o755 });
  const temporary = await NodeFSP.mkdtemp(NodePath.join(NodePath.dirname(output), ".pi-durable-"));
  try {
    const executable = NodePath.join(temporary, NODE_FILE);
    await NodeFSP.mkdir(NodePath.dirname(executable), { mode: 0o755 });
    await NodeFSP.writeFile(executable, node, { mode: 0o755 });

    if (input.target === "linux-x64") {
      if (!input.linuxLibatomicDir) throw new Error("Supply --linux-libatomic-dir for linux-x64");
      const libatomic = await Effect.runPromise(
        readPreparedLibatomic({ dir: input.linuxLibatomicDir, arch: "x64", repoRoot }).pipe(
          Effect.provide([NodeServices.layer, Digest.layerWebCrypto]),
        ),
      );
      await NodeFSP.mkdir(NodePath.join(temporary, "lib"), { mode: 0o755 });
      await NodeFSP.writeFile(NodePath.join(temporary, LINUX_LIBATOMIC_FILE), libatomic.libatomic, {
        mode: 0o644,
      });
      await NodeFSP.writeFile(
        NodePath.join(temporary, `${LINUX_LIBATOMIC_FILE}.LICENSE`),
        libatomic.license,
        { mode: 0o644 },
      );
      await NodeFSP.writeFile(
        NodePath.join(temporary, "lib/provenance.json"),
        JSON.stringify(libatomic.provenance),
        { mode: 0o644 },
      );
      await execFile("patchelf", ["--set-rpath", "$ORIGIN/../lib", executable]);
    }
    if (
      runtimeTarget(
        HostProcess.Platform.defaultValue(),
        HostProcess.Architecture.defaultValue(),
      ) === input.target
    ) {
      const { stdout } = await execFile(executable, ["--version"], { env: {} });
      if (stdout.trim() !== `v${pin.node}`) throw new Error(`Expected standalone Node ${pin.node}`);
    }

    await NodeFSP.mkdir(NodePath.join(temporary, "licenses"), { mode: 0o755 });
    await NodeFSP.writeFile(
      NodePath.join(temporary, "licenses/Node.LICENSE"),
      await NodeFSP.readFile(input.nodeLicense),
      { mode: 0o644 },
    );
    await NodeFSP.writeFile(
      NodePath.join(temporary, "licenses/T3.LICENSE"),
      await NodeFSP.readFile(NodePath.join(repoRoot, "LICENSE")),
      { mode: 0o644 },
    );
    const { root, vendor, bundled } = await readDependencies(input.target);
    for (const dependency of bundled.values()) {
      const entries = await NodeFSP.readdir(dependency.directory, { withFileTypes: true });
      for (const { name: file } of entries.filter(
        (entry) => entry.isFile() && isLicenseOrNotice(entry.name),
      )) {
        await NodeFSP.writeFile(
          NodePath.join(temporary, "licenses", `${dependency.name.replaceAll("/", "+")}.${file}`),
          await NodeFSP.readFile(NodePath.join(dependency.directory, file)),
          { mode: 0o644 },
        );
      }
    }
    await stageDependencies(temporary, input.target, root, vendor);
    await esbuild.build({
      absWorkingDir: repoRoot,
      entryPoints: [`${providerDir}/runtime/host.ts`],
      outfile: NodePath.join(temporary, HOST_FILE),
      bundle: true,
      platform: "node",
      target: "node26",
      format: "esm",
      external: [libraryName],
      define: { "import.meta.main": "false" },
    });
    await NodeFSP.chmod(NodePath.join(temporary, HOST_FILE), 0o644);

    // oxlint-disable-next-line t3code/no-raw-git-process -- Pi runtime build script outside T3 runtime.
    const { stdout: commit } = await execFile("git", ["rev-parse", "HEAD"], { cwd: repoRoot });
    const manifest = {
      version: 1,
      target: input.target,
      sourceCommit: commit.trim(),
      nodeVersion: pin.node,
      nodeInputSha256: input.nodeSha256,
      protocol: pin.protocol,
      libraries: [...new Map([...vendor, ...bundled]).values()]
        .map(({ name, version, snapshot, integrity }) => ({ name, version, snapshot, integrity }))
        .sort((a, b) => (a.snapshot < b.snapshot ? -1 : a.snapshot === b.snapshot ? 0 : 1)),
      files: await captureRuntimeFiles(temporary, input.target),
    } satisfies Manifest;
    await NodeFSP.writeFile(
      NodePath.join(temporary, MANIFEST_FILE),
      encodeRuntimeManifest(manifest),
      { flag: "wx", mode: 0o644 },
    );
    const { digest } = await verifyRuntimeTree(temporary, { target: input.target });
    await NodeFSP.rename(temporary, output);
    return { digest, manifest };
  } finally {
    await NodeFSP.rm(temporary, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const { values } = NodeUtil.parseArgs({
    options: {
      target: { type: "string" },
      "node-binary": { type: "string" },
      "node-sha256": { type: "string" },
      "node-license": { type: "string" },
      "linux-libatomic-dir": { type: "string" },
      "output-dir": { type: "string" },
    },
  });
  if (!isTarget(values.target) || !values["output-dir"]) {
    throw new Error("Supply --target darwin-arm64|linux-x64 and --output-dir");
  }
  const { digest, manifest } = await buildPiDurableRuntime({
    target: values.target,
    nodeBinary: values["node-binary"] ?? "",
    nodeSha256: values["node-sha256"] ?? "",
    nodeLicense: values["node-license"] ?? "",
    ...(values["linux-libatomic-dir"] === undefined
      ? {}
      : { linuxLibatomicDir: values["linux-libatomic-dir"] }),
    outputDir: values["output-dir"],
  });
  const bytes = manifest.files.reduce((total, file) => total + file.bytes, 0);
  process.stdout.write(
    `Pi Durable ${manifest.target}: ${digest} (${manifest.files.length} files, ${bytes} bytes)\n`,
  );
}
