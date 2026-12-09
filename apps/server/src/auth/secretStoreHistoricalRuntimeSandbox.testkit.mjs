import * as NodeChildProcess from "node:child_process";
import * as NodeDgram from "node:dgram";
import * as NodeDns from "node:dns";
import * as NodeDnsPromises from "node:dns/promises";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeHttp2 from "node:http2";
import * as NodeHttps from "node:https";
import * as NodeModule from "node:module";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";
import * as NodeTls from "node:tls";
import * as NodeWorkerThreads from "node:worker_threads";

const denialLog = process.env.T3CODE_HISTORICAL_DENIAL_LOG;
const port = Number(process.env.T3CODE_PORT);
const fixtureHost = "127.0.0.1";
const fixtureOrigin = `http://${fixtureHost}:${port}`;

function logDenied(method, target, args = []) {
  NodeFS.appendFileSync(denialLog, `${JSON.stringify({ method, target, args })}\n`, {
    mode: 0o600,
  });
}

function safeArgument(argument) {
  if (typeof argument !== "string" || !/^[a-zA-Z0-9._/-]{1,100}$/.test(argument))
    return "<redacted>";
  if (argument.startsWith("/")) return NodePath.basename(argument);
  return argument;
}

function denyProcess(method, command, args) {
  const executable = typeof command === "string" ? command.split(/\s+/, 1)[0] : undefined;
  const target =
    executable?.startsWith("/bin/") ||
    executable?.startsWith("/usr/bin/") ||
    executable?.startsWith("/usr/sbin/")
      ? executable
      : safeArgument(executable);
  logDenied(method, target, Array.isArray(args) ? args.map(safeArgument) : []);
  return Object.assign(new Error("Historical fixture blocks external executables."), {
    code: "ENOENT",
    errno: -2,
  });
}

function rejectedChild(error, callback) {
  const child = new NodeChildProcess.ChildProcess();
  child.stdout = new NodeStream.PassThrough();
  child.stderr = new NodeStream.PassThrough();
  if (callback !== undefined) child.once("error", (failure) => callback(failure, "", ""));
  process.nextTick(() => {
    child.stdout.end();
    child.stderr.end();
    child.emit("error", error);
    child.emit("close", -2, null);
  });
  return child;
}

const processes = NodeChildProcess.default;
for (const method of ["spawn", "execFile", "exec", "fork"]) {
  processes[method] = (command, ...args) =>
    rejectedChild(
      denyProcess(method, command, args[0]),
      args.findLast((arg) => typeof arg === "function"),
    );
}
for (const method of ["execFileSync", "execSync"]) {
  processes[method] = (command, args) => {
    throw denyProcess(method, command, args);
  };
}
processes.spawnSync = (command, args) => {
  const error = denyProcess("spawnSync", command, args);
  return {
    pid: 0,
    status: null,
    signal: null,
    error,
    output: [null, Buffer.alloc(0), Buffer.alloc(0)],
    stdout: Buffer.alloc(0),
    stderr: Buffer.alloc(0),
  };
};
NodeChildProcess.ChildProcess.prototype.spawn = function (options) {
  throw denyProcess("ChildProcess.spawn", options.file, options.args);
};
NodeWorkerThreads.default.Worker = function (_source, options) {
  throw denyProcess("Worker", options?.eval === true ? "eval-worker" : "worker-file");
};

const blockedBindings = new Set([
  "spawn_sync",
  "process_wrap",
  "pipe_wrap",
  "tcp_wrap",
  "udp_wrap",
  "cares_wrap",
]);
const binding = process.binding;
process.binding = function (name) {
  if (blockedBindings.has(name)) throw denyProcess("process.binding", name);
  return binding.call(process, name);
};
if (typeof process.execve === "function") {
  process.execve = (file, args) => {
    throw denyProcess("process.execve", file, args);
  };
}

function networkTarget(input) {
  const socketPath = typeof input === "string" ? input : input?.path;
  if (typeof socketPath === "string" && NodePath.isAbsolute(socketPath))
    return `ipc:${safeArgument(NodePath.basename(socketPath))}`;
  try {
    const url = new URL(input?.url ?? input);
    return `${url.protocol}//${url.host}${url.pathname}`;
  } catch {
    if (typeof input === "string") return safeArgument(input);
    if (typeof input !== "object" || input === null) return "<non-URL endpoint>";
    const host = input.hostname ?? input.host;
    return `${safeArgument(host)}:${typeof input.port === "number" ? input.port : "<port>"}`;
  }
}

function denyNetwork(method, target) {
  logDenied(method, networkTarget(target));
  return Object.assign(new Error("Historical fixture blocks network access."), {
    code: "ECONNREFUSED",
  });
}

for (const [module, name, methods] of [
  [NodeHttp.default, "http", ["request", "get"]],
  [NodeHttps.default, "https", ["request", "get"]],
  [NodeHttp2.default, "http2", ["connect"]],
  [NodeNet.default, "net", ["connect", "createConnection"]],
  [NodeTls.default, "tls", ["connect"]],
  [NodeDgram.default, "dgram", ["createSocket"]],
  [NodeDgram.Socket.prototype, "dgram.Socket", ["bind", "connect", "send"]],
]) {
  for (const method of methods) {
    module[method] = (target) => {
      throw denyNetwork(`${name}.${method}`, target);
    };
  }
}
NodeDgram.default.Socket = function (type) {
  throw denyNetwork("dgram.Socket", type);
};

for (const [dns, name] of [
  [NodeDns.default, "dns"],
  [NodeDnsPromises.default, "dns.promises"],
]) {
  for (const [api, prefix] of [
    [dns, name],
    [dns.Resolver.prototype, `${name}.Resolver`],
  ]) {
    for (const method of Object.keys(api)) {
      if (method.startsWith("resolve") || ["lookup", "lookupService", "reverse"].includes(method)) {
        api[method] = (target) => {
          throw denyNetwork(`${prefix}.${method}`, target);
        };
      }
    }
  }
  dns.Resolver = function () {
    throw denyNetwork(`${name}.Resolver`);
  };
}
NodeNet.Socket.prototype.connect = function (target) {
  throw denyNetwork("Socket.connect", target);
};
if (typeof globalThis.WebSocket === "function") {
  globalThis.WebSocket = function (target) {
    throw denyNetwork("WebSocket", target);
  };
}
globalThis.fetch = async (target) => {
  if (
    process.env.T3CODE_HISTORICAL_DISCOVERY_FIXTURE === "1" &&
    String(target) === `${fixtureOrigin}/.well-known/t3/environment`
  ) {
    return Response.json({
      environmentId: "vault-fixture",
      label: "Vault fixture",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.1.11",
      orchestrationProtocolVersion: 2,
      capabilities: { repositoryIdentity: true },
    });
  }
  throw denyNetwork("fetch", target);
};

NodeNet.Server.prototype.listen = function (...args) {
  const first = args[0];
  const endpoint =
    typeof first === "object" && first !== null ? first : { port: first, host: args[1] };
  if (endpoint.port !== port || endpoint.host !== fixtureHost || endpoint.path !== undefined)
    throw denyNetwork("Server.listen", typeof first === "string" ? first : endpoint);
  NodeFS.writeSync(2, "VAULT_HISTORICAL_LISTENER_ATTEMPT\n");
  this.address = () => ({ address: fixtureHost, family: "IPv4", port });
  queueMicrotask(() => {
    this.emit("listening");
    const callback = args.at(-1);
    if (typeof callback === "function") callback.call(this);
  });
  return this;
};

if (process.env.T3CODE_HISTORICAL_MKDIR_BARRIER === "1") {
  const live = NodePath.join(process.env.T3CODE_HOME, "userdata", "secrets");
  const mkdir = NodeFS.default.mkdir;
  NodeFS.default.mkdir = (path, options, callback) => {
    if (path !== live || options?.recursive !== true || options.mode !== 0o700)
      return mkdir(path, options, callback);
    mkdir(path, options, (error, created) => {
      if (error) return callback(error);
      process.once("message", () => callback(null, created));
      process.send("live-directory-open");
    });
  };
}

const state = NodePath.join(process.env.T3CODE_HOME, "userdata", "server-runtime.json");
const rename = NodeFS.default.rename;
NodeFS.default.rename = (from, to, callback) => {
  rename(from, to, (error) => {
    if (!error && to === state && process.argv[2] === "serve") {
      NodeFS.writeSync(2, "VAULT_HISTORICAL_RUNTIME_PUBLISHED\n");
      if (!process.connected) process.exit(91);
      const targetVersion = process.env.T3CODE_HISTORICAL_UPDATE_TARGET;
      if (targetVersion !== undefined) {
        process.once("message", (message) => {
          NodeFS.writeFileSync(NodePath.join(process.env.TMPDIR, "update-reply"), message.type, {
            mode: 0o600,
          });
        });
        process.send({
          type: "request-update",
          targetVersion,
          dbPath: NodePath.join(NodePath.dirname(state), "statev2.sqlite"),
        });
      }
    }
    callback(error);
  });
};
NodeModule.syncBuiltinESMExports();

const sqliteClient = "@t3tools/shared/nodeSqliteClient";
const sqliteFixture = new URL("./secretStoreHistoricalRuntimeSqlite.testkit.mjs", import.meta.url)
  .href;
NodeModule.registerHooks({
  resolve(specifier, context, next) {
    if (specifier === sqliteClient && context.parentURL !== sqliteFixture)
      return { url: sqliteFixture, shortCircuit: true };
    return next(specifier, context);
  },
});
