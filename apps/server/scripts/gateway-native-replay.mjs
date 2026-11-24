import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const script = NodeURL.fileURLToPath(import.meta.url);
const seatbelt = "/usr/bin/sandbox-exec";
const repository = await NodeFSP.realpath(
  NodeURL.fileURLToPath(new URL("../../..", import.meta.url)),
);
const usage =
  "node apps/server/scripts/gateway-native-replay.mjs <outside-repo-lab> <codex-binary> <claude-binary> [case ...]";

function within(root, path) {
  const child = NodePath.relative(root, path);
  return child !== ".." && !child.startsWith("../") && !NodePath.isAbsolute(child);
}

function policy(home, run, executables, deniedProbe) {
  const literals = executables.map((path) => JSON.stringify(path)).join(" ");
  return `
    (version 1)
    (allow default)
    (deny network-inbound network-outbound network-bind)
    (allow network-inbound network-bind (local ip "localhost:*"))
    (allow network-outbound (remote ip "localhost:*"))
    (deny file-read-data
      (require-all
        (subpath ${JSON.stringify(home)})
        (require-not (require-any
          (subpath ${JSON.stringify(repository)})
          (subpath ${JSON.stringify(run)})
          (literal ${literals})))))
    (deny file-read*
      (literal ${JSON.stringify(deniedProbe)})
      (subpath ${[
        ".t3/userdata",
        ".claude",
        ".claude.json",
        ".codex",
        ".ws-keys",
        ".config/claude",
        ".config/codex",
        "Library/Keychains",
      ]
        .map((path) => JSON.stringify(NodePath.join(home, path)))
        .join(" ")}
               ${JSON.stringify(NodePath.join(repository, ".t3"))}
               ${JSON.stringify(NodePath.join(repository, ".git"))}
               "/Library/Application Support/ClaudeCode")
      (regex #"/[.]env([.]|$)"))
    (deny mach-lookup (global-name "com.apple.SecurityServer" "com.apple.securityd"))
    (deny file-write* (require-not (require-any (subpath ${JSON.stringify(run)}) (literal "/dev/null"))))
  `;
}

async function denied(operation) {
  try {
    await operation();
    return false;
  } catch (error) {
    return error.code === "EPERM" || error.code === "EACCES";
  }
}

async function proveIsolation(probe) {
  const readDenied = await denied(() => NodeFSP.readFile(probe));
  const writeDenied = await denied(() => NodeFSP.writeFile(probe, "", { flag: "a" }));
  const listener = NodeNet.createServer();
  listener.listen(0, "127.0.0.1");
  await NodeEvents.once(listener, "listening");
  try {
    // Seatbelt rejects this TEST-NET connect at the syscall, before sending any packet.
    const outboundDenied = await denied(async () => {
      const socket = NodeNet.connect(80, "192.0.2.1");
      socket.setTimeout(500, () => socket.destroy(new Error("Seatbelt did not reject the probe.")));
      try {
        await NodeEvents.once(socket, "connect");
      } finally {
        socket.destroy();
      }
    });
    const isolation = { readDenied, writeDenied, outboundDenied, loopbackBind: true };
    return isolation;
  } finally {
    await new Promise((done) => listener.close(done));
  }
}

async function worker(run, probe, binaries, cases) {
  const report = NodePath.join(run, "isolation.json");
  const isolation = await proveIsolation(probe);
  await NodeFSP.writeFile(report, JSON.stringify(isolation, null, 2) + "\n");
  if (!Object.values(isolation).every(Boolean)) return 1;
  const { runMatrix } = await import("./gateway-native-replay/matrix.mjs");
  return await runMatrix(run, binaries, cases);
}

async function launch(args) {
  if (args.length < 3 || args.slice(0, 3).some((path) => !NodePath.isAbsolute(path))) {
    console.error(usage);
    return 2;
  }
  try {
    await NodeFSP.access(seatbelt);
  } catch {
    console.error("Seatbelt is required for the offline replay.");
    return 2;
  }
  const home = await NodeFSP.realpath(NodeOS.userInfo().homedir);
  const lab = await NodeFSP.realpath(args[0]);
  if (
    within(repository, lab) ||
    lab === home ||
    (within(home, lab) &&
      NodePath.relative(home, lab)
        .split("/")
        .some((component) => component.startsWith(".")))
  ) {
    console.error(
      "Choose an existing lab directory outside the checkout and private home directories.",
    );
    return 2;
  }

  const node = await NodeFSP.realpath(process.execPath);
  const binaries = await Promise.all(
    args.slice(1, 3).map((path) => NodeFSP.realpath(path).catch(() => null)),
  );
  if (
    binaries.some(
      (path) =>
        path !== null &&
        within(home, path) &&
        NodePath.relative(home, path)
          .split("/")
          .some((part) => part.startsWith(".") && part !== ".local"),
    )
  ) {
    console.error(
      "Harness binaries inside personal configuration directories are unavailable to this lab.",
    );
    return 2;
  }
  const run = await NodeFSP.mkdtemp(NodePath.join(lab, "i1-"));
  const probeRoot = await NodeFSP.mkdtemp(NodePath.join(lab, "seatbelt-probe-"));
  const probe = NodePath.join(probeRoot, "outside");
  const isolatedHome = NodePath.join(run, "home");
  const tmp = NodePath.join(run, "tmp");
  let child;
  const stop = () => child?.kill("SIGTERM");
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    await NodeFSP.writeFile(probe, "Synthetic Seatbelt read-control.\n", { mode: 0o600 });
    await Promise.all([isolatedHome, tmp].map((path) => NodeFSP.mkdir(path, { mode: 0o700 })));
    const filter = policy(home, run, [node, ...binaries.filter(Boolean)], probe);
    console.log(run);
    child = NodeChildProcess.spawn(
      seatbelt,
      [
        "-p",
        filter,
        node,
        script,
        "--worker",
        run,
        probe,
        ...binaries.map((path) => path ?? ""),
        ...args.slice(3),
      ],
      {
        cwd: run,
        env: {
          PATH: `${NodePath.dirname(node)}:/usr/bin:/bin`,
          HOME: isolatedHome,
          TMPDIR: tmp,
          CLAUDE_CODE_TMPDIR: tmp,
          __CFPREFERENCES_AVOID_DAEMON: "1",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
        },
        stdio: "ignore",
      },
    );
    const [code] = await NodeEvents.once(child, "close");
    return code ?? 1;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    await NodeFSP.rm(probeRoot, { recursive: true, force: true });
    await Promise.all(
      [isolatedHome, tmp].map((path) => NodeFSP.rm(path, { recursive: true, force: true })),
    );
  }
}

const [first, ...rest] = process.argv.slice(2);
try {
  process.exitCode =
    first === "--worker"
      ? await worker(rest[0], rest[1], { codex: rest[2], claude: rest[3] }, rest.slice(4))
      : await launch([first, ...rest].filter((value) => value !== undefined));
} catch {
  console.error("The offline replay stopped before completion. Inspect the lab status files.");
  process.exitCode = 1;
}
