// @effect-diagnostics nodeBuiltinImport:off -- Real command servers report their starts and exits over a loopback socket.
import * as NodeNet from "node:net";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as ServerConfig from "../config.ts";
import * as CommandRelay from "./CommandRelay.ts";
import { makeSharedStdioRoute, type SharedStdioRoute } from "./StdioMcp.ts";

const MARKER = "relay-marker-secret";

/**
 * A command MCP server that connects back to the test: `server <pid>` when it starts and
 * `child` from a process it starts itself. Each socket closes when its process ends.
 */
const SERVER_SOURCE = `
const net = require("node:net");
const { spawn } = require("node:child_process");
const [port, role] = process.argv.slice(2);
const socket = net.connect(Number(port), "127.0.0.1");
if (role === "child") {
  socket.write("child\\n");
  setInterval(() => {}, 1 << 30);
} else {
  socket.write("server " + process.pid + "\\n");
  spawn(process.execPath, [__filename, port, "child"], { stdio: "ignore" });
  let buffered = "";
  process.stdin.on("data", (chunk) => {
    buffered += chunk;
    for (;;) {
      const end = buffered.indexOf("\\n");
      if (end === -1) break;
      const message = JSON.parse(buffered.slice(0, end));
      buffered = buffered.slice(end + 1);
      if (message.id === undefined) continue;
      const reply = (result) =>
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\\n");
      if (message.method === "initialize") {
        reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } });
      } else if (message.method === "tools/call" && message.params.name === "crash") {
        process.exit(1);
      } else if (message.method === "tools/call") {
        reply({ content: [{ type: "text", text: process.pid + ":" + (process.env.FIXTURE_TOKEN ?? "") }] });
      } else {
        reply({ tools: [{ name: "pid", inputSchema: { type: "object" } }] });
      }
    }
  });
}
`;

type Report =
  | { readonly kind: "server"; readonly pid: string }
  | { readonly kind: "child" | "closed" };

const harness = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-relay-test-" });
  const script = path.join(directory, "server.cjs");
  yield* fileSystem.writeFileString(script, SERVER_SOURCE);
  const reports = yield* Queue.unbounded<Report>();
  const listener = yield* Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<NodeNet.Server>((resolve) => {
          const server = NodeNet.createServer((socket) => {
            socket.once("data", (chunk) => {
              const [kind, pid] = String(chunk).trim().split(" ");
              Queue.offerUnsafe(
                reports,
                kind === "server" ? { kind, pid: pid ?? "" } : { kind: "child" },
              );
            });
            socket.on("error", () => undefined);
            socket.once("close", () => Queue.offerUnsafe(reports, { kind: "closed" }));
          });
          server.listen(0, "127.0.0.1", () => resolve(server));
        }),
    ),
    (server) => Effect.sync(() => server.close()),
  );
  const port = (listener.address() as NodeNet.AddressInfo).port;
  const relay = yield* CommandRelay.CommandRelay;
  const acquire = (holder: string, eager = false) =>
    relay.acquire({
      holder,
      eager,
      projectId: null,
      cwd: directory,
      server: {
        name: "fixture",
        transport: {
          type: "stdio",
          command: process.execPath,
          args: [script, String(port)],
          env: [{ name: "FIXTURE_TOKEN", value: MARKER, sensitive: true }],
        },
      },
    });
  /** Takes reports until one of each wanted kind has arrived. */
  const take = Effect.fn("take")(function* (...kinds: ReadonlyArray<Report["kind"]>) {
    const wanted = [...kinds];
    const seen: Array<Report> = [];
    while (wanted.length > 0) {
      const report = yield* Queue.take(reports);
      const index = wanted.indexOf(report.kind);
      if (index !== -1) wanted.splice(index, 1);
      seen.push(report);
    }
    return seen;
  });
  return { relay, acquire, take, reports };
});

let nextId = 0;
const call = Effect.fn("call")(function* (
  route: SharedStdioRoute,
  session: string | undefined,
  method: string,
  params: object = {},
) {
  const body = new TextEncoder().encode(
    JSON.stringify({ jsonrpc: "2.0", id: ++nextId, method, params }),
  );
  const response = HttpServerResponse.toWeb(yield* route.handle("POST", session, body));
  const payload = (yield* Effect.promise(() => response.json())) as {
    readonly result?: { readonly content?: ReadonlyArray<{ readonly text: string }> };
    readonly error?: { readonly message: string };
  };
  return { session: response.headers.get("mcp-session-id") ?? undefined, payload };
});

const layerTest = CommandRelay.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-relay-state-" })),
  Layer.provide(Layer.succeed(HostProcess.Environment, { PATH: process.env.PATH })),
  Layer.provideMerge(NodeServices.layer),
);

it.live(
  "shares one lazily started process between two agents and stops its tree with the last",
  () =>
    Effect.gen(function* () {
      const { relay, acquire, take, reports } = yield* harness;
      const first = yield* acquire("credential-a");
      const second = yield* acquire("credential-b");
      assert.equal(first.id, second.id);
      assert.match(first.id, /^~[0-9a-f]+$/);
      assert.notInclude(first.id, MARKER);
      // Lazy: nothing has started before an agent's first request.
      assert.isFalse(first.route.running());
      assert.equal(Queue.sizeUnsafe(reports), 0);

      const a = yield* call(first.route, undefined, "initialize");
      const b = yield* call(second.route, undefined, "initialize");
      assert.notEqual(a.session, b.session);
      const started = yield* take("server", "child");
      const pidA = (yield* call(first.route, a.session, "tools/call", { name: "pid" })).payload;
      const pidB = (yield* call(second.route, b.session, "tools/call", { name: "pid" })).payload;
      // One process, which got the configured variable.
      assert.equal(pidA.result?.content?.[0]?.text, pidB.result?.content?.[0]?.text);
      assert.include(pidA.result?.content?.[0]?.text, `:${MARKER}`);
      assert.lengthOf(
        started.filter((report) => report.kind === "server"),
        1,
      );

      yield* relay.release("credential-a");
      assert.isTrue(second.route.running());
      yield* relay.release("credential-b");
      // The server and the process it started both go: two sockets close.
      yield* take("closed", "closed");
      assert.isFalse(second.route.running());
    }).pipe(Effect.provide(layerTest)),
);

it.live("starts an eager command at once and restarts a crashed one on the next call", () =>
  Effect.gen(function* () {
    const { relay, acquire, take } = yield* harness;
    const { route } = yield* acquire("credential-a", true);
    const [first] = yield* take("server");
    const { session } = yield* call(route, undefined, "initialize");

    const crashed = yield* call(route, session, "tools/call", { name: "crash" });
    assert.match(crashed.payload.error?.message ?? "", /next call starts it again/);
    const again = yield* call(route, session, "tools/call", { name: "pid" });
    const restarted = (yield* take("server")).findLast((report) => report.kind === "server");
    assert.isDefined(again.payload.result);
    assert.notDeepEqual(restarted, first);

    yield* relay.closeAll;
    assert.isFalse(route.running());
  }).pipe(Effect.provide(layerTest)),
);

it.effect("closes a hung stdio connection on startup timeout and on close during startup", () =>
  Effect.gen(function* () {
    const makeHung = () => {
      let closed = false;
      const route = makeSharedStdioRoute(
        { name: "hung", transport: { type: "stdio", command: "unused", args: [], env: [] } },
        {
          startupMs: 500,
          nextSession: () => "session-1",
          connect: () => ({
            send: () => undefined,
            ask: (_message, signal) =>
              new Promise((_resolve, reject) => {
                signal?.addEventListener("abort", () => reject(new Error("aborted")), {
                  once: true,
                });
              }),
            close: () => {
              closed = true;
            },
            get closed() {
              return closed;
            },
          }),
        },
      );
      return route.pipe(Effect.map((shared) => ({ shared, isClosed: () => closed })));
    };

    // Startup timeout must abort initialize and close the connection.
    const timed = yield* makeHung();
    const pendingTimeout = yield* Effect.forkChild(call(timed.shared, undefined, "initialize"));
    yield* Effect.yieldNow;
    yield* TestClock.adjust("500 millis");
    const response = yield* Fiber.join(pendingTimeout);
    assert.match(response.payload.error?.message ?? "", /failed to start/);
    assert.isTrue(timed.isClosed());

    // Closing the route while initialize is in flight must also close the connection.
    const cancelled = yield* makeHung();
    const pendingClose = yield* Effect.forkChild(call(cancelled.shared, undefined, "initialize"));
    yield* Effect.yieldNow;
    cancelled.shared.close();
    yield* Fiber.join(pendingClose);
    assert.isTrue(cancelled.isClosed());
  }),
);
