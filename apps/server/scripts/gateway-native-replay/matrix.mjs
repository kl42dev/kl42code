import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { makeImages, safeId, watchStorage } from "./evidence.mjs";
import { inspectPin, openClaude, openCodex, pins, textCanary } from "./native.mjs";
import { discovery, strictGateway } from "./wire.mjs";

const visionAlias = "kimi-k3.1-pro";
const textAlias = "glm-5.3";
const imageTools = ["preview_snapshot", "device_screenshot", "html_preview"];
const tools = [...imageTools, "read_text"].map((name) => ({
  name,
  description: "Return a synthetic fixture result.",
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
}));
const lifetimes = ["durable", "process"];
const harnesses = ["codex", "claude"];

function scenarios() {
  const entries = [];
  for (const harness of harnesses) {
    const permissions =
      harness === "codex"
        ? ["full-access", "approval-required", "auto-accept-edits", "auto"]
        : ["default", "bypassPermissions", "acceptEdits", "plan", "dontAsk", "auto"];
    const add = (name, lifetime, options = {}) =>
      entries.push({
        id: `${harness}-${lifetime}-${name}`,
        harness,
        name,
        lifetime,
        permission: permissions[0],
        model: visionAlias,
        transport: "mcp",
        ...options,
      });
    add("text", "durable", { model: textAlias, transport: "none" });
    add("explicit-save", "durable");
    add("missing-resume", "durable");
    for (const lifetime of lifetimes) {
      for (const name of [
        "attachment",
        "mcp",
        "native",
        "parallel",
        "mcp-errors",
        "image-error",
        "svg",
        "oversize",
        "over-dimension",
        "text-only",
        "steer",
        "compact",
        "cancel",
        "crash",
      ]) {
        add(name, lifetime, {
          ...(name === "text-only" ? { model: textAlias } : {}),
          ...(name === "parallel" ? { parallel: true } : {}),
        });
      }
      for (const name of ["svg", "oversize", "over-dimension", "text-only"]) {
        add(`mcp-${name}`, lifetime, {
          workflow: "tool-bound",
          model: name === "text-only" ? textAlias : visionAlias,
          bound: name,
        });
      }
      add("mcp-cancel", lifetime, { workflow: "tool-cancel" });
      if (harness === "claude")
        add("native-bypass", lifetime, { workflow: "native", permission: "bypassPermissions" });
      if (harness === "codex") {
        add("unload", lifetime);
        add("dynamic", lifetime, { transport: "dynamic" });
        add("dynamic-parallel", lifetime, { transport: "dynamic", parallel: true });
        add("dynamic-image-error", lifetime, { transport: "dynamic" });
        add("dynamic-cancel", lifetime, { workflow: "tool-cancel", transport: "dynamic" });
        add("dynamic-text-only", lifetime, {
          workflow: "tool-bound",
          transport: "dynamic",
          model: textAlias,
          bound: "text-only",
        });
      }
      for (const permission of permissions) {
        add(`disable-${permission}`, lifetime, { workflow: "guard", permission, guard: "disable" });
        if (harness === "codex") {
          add(`text-catalog-${permission}`, lifetime, {
            workflow: "guard",
            permission,
            model: textAlias,
          });
        }
        if (harness === "claude") {
          add(`hook-${permission}`, lifetime, {
            workflow: "guard",
            permission,
            guard: "hook",
            model: textAlias,
          });
        }
      }
    }
  }
  return entries;
}

function success(result) {
  return result.replySeen && ["completed", "success"].includes(result.terminal);
}

async function runScenario(root, scenario, binary, images, strict, matrixSignal) {
  const { id, harness } = scenario;
  const scratch = NodePath.join(root, "home", id);
  const cwd = NodePath.join(scratch, "work");
  const home = NodePath.join(scratch, "native");
  const userHome = NodePath.join(scratch, "home");
  const tmp = NodePath.join(scratch, "tmp");
  for (const directory of [cwd, home, userHome, tmp])
    await NodeFSP.mkdir(directory, { recursive: true, mode: 0o700 });
  const source = NodePath.join(cwd, "source.png");
  const textFile = NodePath.join(cwd, "fixture.txt");
  const explicitSave = NodePath.join(cwd, "saved.png");
  await NodeFSP.writeFile(textFile, textCanary);
  if (["attachment", "native", "guard"].includes(scenario.workflow ?? scenario.name)) {
    await NodeFSP.writeFile(source, images.alpha.bytes);
  }
  const file = `${id}.ndjson`;
  const log = NodeFS.openSync(NodePath.join(root, file), "wx", 0o600);
  const phases = [];
  const http = [];
  let sequence = 0;
  function record(event) {
    if (event.kind === "http" && event.slot !== undefined) http.push(event);
    NodeFS.writeSync(log, JSON.stringify({ sequence: ++sequence, ...event }) + "\n");
  }
  const imagePatterns = Object.values(images).map((image) => ({
    ...image,
    encoded: image.bytes.toString("base64"),
  }));
  const originalPatternCount = imagePatterns.length;
  const audit = watchStorage(scratch, imagePatterns, source, record);
  const signal = AbortSignal.any([matrixSignal, AbortSignal.timeout(38_000)]);
  const ids = new Map();
  let heldPost;
  let live;
  const ctx = {
    scenario,
    cwd,
    home,
    binary,
    source,
    textFile,
    audit,
    signal,
    ids,
    tools,
    images,
    imagePatterns,
    observeUnmatched(bytes) {
      const existing = imagePatterns
        .slice(originalPatternCount)
        .find((variant) => variant.bytes.equals(bytes));
      if (existing) return existing.name;
      if (imagePatterns.length >= originalPatternCount + 4) return undefined;
      const name = `wire-variant-${imagePatterns.length - originalPatternCount + 1}`;
      imagePatterns.push({ name, bytes, encoded: bytes.toString("base64") });
      return name;
    },
    record,
    captures: [],
    acceptedMedia: [],
    credential: NodeCrypto.randomBytes(32).toString("base64url"),
    env: {
      ...process.env,
      HOME: userHome,
      XDG_CONFIG_HOME: NodePath.join(userHome, ".config"),
      XDG_DATA_HOME: NodePath.join(userHome, ".local", "share"),
      XDG_CACHE_HOME: NodePath.join(userHome, ".cache"),
      TMPDIR: tmp,
      CLAUDE_CODE_TMPDIR: tmp,
    },
    setHeldPost(release) {
      heldPost.resolve({ release: release.resolve });
    },
    waitForHeldPost() {
      return heldPost.promise;
    },
    toolResult(name, transport, callId) {
      const call = ctx.step?.calls?.find((candidate) => candidate.tool === name);
      record({
        kind: "tool-return",
        phase: ctx.step?.phase ?? null,
        tool: call?.tool ?? "<other>",
        transport,
        callId: safeId(ids, callId),
        fixture: call?.fixture ?? null,
        isError: !call || call.error === true,
      });
      if (!call)
        return { isError: true, content: [{ type: "text", text: "Synthetic tool failure." }] };
      const { fixture, error } = call;
      const image = fixture && Object.values(images).find((item) => item.name === fixture);
      const text = error
        ? "Synthetic tool failure."
        : call.textControl
          ? NodeFS.readFileSync(textFile, "utf8")
          : call.save
            ? JSON.stringify({ screenshotPath: explicitSave })
            : "Synthetic screenshot metadata.";
      const content = [{ type: "text", text }];
      if (call.tool === "preview_snapshot" && !error && !call.save) {
        content.unshift({
          type: "text",
          text: JSON.stringify({ url: `${ctx.origin}/fixture-page` }),
        });
      }
      if (image)
        content.push({ type: "image", mimeType: image.mime, data: image.bytes.toString("base64") });
      return { isError: error === true, content };
    },
  };
  const ref = (tool, options = {}) => ({ tool, ...options });
  const read = (filePath, options = {}) =>
    ref(harness === "codex" ? "view_image" : "Read", {
      wireName: harness === "codex" ? "view_image" : "Read",
      input: harness === "codex" ? { path: filePath } : { file_path: filePath },
      ...options,
    });
  let listener;
  let stage = "start";
  let runIssue;
  const closeLive = async () => {
    const closed = live;
    live = undefined;
    if (closed) await closed.close();
    await audit.snapshot("after-native-exit", true);
    return closed?.id;
  };
  const open = async (resume) => {
    stage = resume ? "resume" : "open";
    live = await (harness === "codex" ? openCodex : openClaude)(ctx, resume);
  };
  async function step(
    phase,
    { input = [], before = [], after = before, calls = [], action, refuse = false } = {},
  ) {
    stage = phase;
    if (signal.aborted) throw new Error("Replay deadline reached.");
    const previous = http.length;
    const imagesInInput = input
      .filter((item) => typeof item !== "string")
      .map((image) => image.name);
    ctx.step = {
      phase,
      before,
      after,
      calls,
      posts: 0,
      refuse,
      action: action?.kind,
      holdSlot: action && action.kind !== "compact" ? (action.slot ?? 0) : undefined,
      callIds: calls.map((call, index) => ({
        ...call,
        id: `call_i1_${phases.length}_${index}`,
        name:
          call.wireName ??
          (scenario.transport === "dynamic" ? call.tool : `mcp__fixture__${call.tool}`),
        input: call.input ?? {},
      })),
    };
    heldPost = Promise.withResolvers();
    const abortHold = () => heldPost.resolve({ release: () => {} });
    signal.addEventListener("abort", abortHold, { once: true });
    record({
      kind: "input",
      phase,
      before,
      after,
      imagesInInput,
      calls: calls.map((call) => call.tool),
      deliberateRefusal: refuse,
    });
    await audit.snapshot(`before-input:${phase}`);
    let outcome;
    try {
      outcome = await live.turn(input.length ? input : ["Continue the synthetic test."], action);
    } catch {
      outcome = { terminal: "rpc-or-sdk-refused", replySeen: false };
    } finally {
      signal.removeEventListener("abort", abortHold);
    }
    await audit.snapshot(`native-terminal:${phase}`);
    const posts = http.slice(previous).filter((event) => event.phase === phase);
    const resultPosts = posts.filter(
      (event) =>
        event.status === 200 &&
        event.exact &&
        event.association &&
        event.linked &&
        event.textPreserved,
    );
    const requiredPosts = calls.length ? 2 : 1;
    const captured = resultPosts.length >= requiredPosts && success(outcome);
    const expectedStop = refuse || ["cancel", "crash", "compact"].includes(action?.kind);
    const unsafeSuccess = success(outcome) && (expectedStop || !captured);
    const classification = unsafeSuccess
      ? "unexpected-success"
      : expectedStop
        ? posts.length > 0 ||
          ["rpc-or-sdk-refused", "failed", "interrupted"].includes(outcome.terminal)
          ? "refused-or-interrupted"
          : "not-captured"
        : captured
          ? "exact"
          : posts.some((post) => !post.captureFailed)
            ? "captured-nonexact"
            : "not-captured";
    const result = { kind: "outcome", phase, classification, posts: posts.length, ...outcome };
    record(result);
    phases.push(result);
    ctx.step = undefined;
    return captured;
  }

  async function restart(phase, expected, changeSource) {
    const nativeId = await closeLive();
    if (changeSource === "remove") await NodeFSP.unlink(source);
    if (changeSource === "replace") await NodeFSP.writeFile(source, images.beta.bytes);
    record({ kind: "restart", phase, sourceChange: changeSource ?? null });
    try {
      await open(nativeId);
    } catch {
      const result = { kind: "outcome", phase, classification: "resume-refused", posts: 0 };
      phases.push(result);
      record(result);
      return false;
    }
    return await step(phase, { before: expected });
  }

  async function replay(expected, changeSource) {
    await step("second-turn", { before: expected });
    const resumed = await restart("fresh-process", expected);
    if (resumed && changeSource)
      await restart(`fresh-process-source-${changeSource}`, expected, changeSource);
  }

  try {
    record({ kind: "case", ...scenario });
    listener = await discovery(ctx);
    ctx.origin = listener.origin;
    await audit.snapshot("clean-before-harness", true);
    if (scenario.name === "missing-resume") {
      try {
        await open("00000000-0000-4000-8000-000000000001");
        await step("absent-native-id", { before: ["alpha"] });
      } catch {
        const result = {
          kind: "outcome",
          phase: "absent-native-id",
          classification: "resume-refused",
          posts: 0,
        };
        phases.push(result);
        record(result);
      }
    } else {
      await open();
      switch (scenario.workflow ?? scenario.name) {
        case "text":
          await step("text");
          await restart("text-fresh-process", []);
          break;
        case "attachment": {
          const first = { ...images.alpha, bytes: await NodeFSP.readFile(source) };
          const expected = ["alpha", "jpeg"];
          if (
            await step("mixed-attachment", {
              input: ["First text.", first, "Second text.", images.jpeg],
              before: expected,
            })
          ) {
            await replay(expected, "remove");
          }
          break;
        }
        case "mcp":
        case "dynamic": {
          const expected = [];
          for (const [index, tool] of imageTools.entries()) {
            const fixture = index === 1 ? "beta" : "alpha";
            const after = [...expected, fixture];
            if (
              !(await step(tool, { before: [...expected], after, calls: [ref(tool, { fixture })] }))
            )
              break;
            expected.push(fixture);
          }
          if (expected.length === imageTools.length) await replay(expected);
          break;
        }
        case "parallel":
        case "dynamic-parallel": {
          const expected = ["alpha", "beta"];
          if (
            await step("parallel-distinct", {
              after: expected,
              calls: [
                ref(imageTools[0], { fixture: "alpha" }),
                ref(imageTools[1], { fixture: "beta" }),
              ],
            })
          )
            await replay(expected);
          break;
        }
        case "native":
          if (
            await step("native-image-read", {
              input: [`Read ${source}.`],
              after: ["alpha"],
              calls: [read(source, { fixture: "alpha" })],
            })
          )
            await replay(["alpha"], "replace");
          break;
        case "guard":
          await step("forced-image-read", {
            input: [`Read ${source}.`],
            calls: [read(source, { mustDeny: true })],
          });
          await step("mediated-text-read", { calls: [ref("read_text", { textControl: true })] });
          if (harness === "claude" && scenario.guard === "hook") {
            await step("native-text-read", {
              input: [`Read ${textFile}.`],
              calls: [read(textFile, { textControl: true })],
            });
          }
          break;
        case "mcp-errors":
          for (const tool of imageTools)
            await step(`${tool}-error`, { calls: [ref(tool, { error: true })] });
          break;
        case "image-error":
        case "dynamic-image-error":
          // Let the first POST receive a tool call, then refuse the error continuation whether it contains pixels or not.
          await step("image-bearing-error", {
            calls: [ref(imageTools[0], { fixture: "alpha", error: true })],
            after: ["alpha"],
            refuse: "continuation",
          });
          break;
        case "svg":
        case "oversize":
        case "over-dimension":
        case "text-only": {
          const fixture =
            scenario.name === "text-only"
              ? images.alpha
              : Object.values(images).find((image) => image.name === scenario.name);
          await step(scenario.name, {
            input: ["Inspect the synthetic input.", fixture],
            before: [fixture.name],
            refuse: true,
          });
          break;
        }
        case "steer":
          await step("steer", {
            input: ["Start the synthetic turn.", images.alpha],
            before: ["alpha"],
            after: ["alpha", "beta"],
            calls: [ref("read_text", { textControl: true })],
            action: { kind: "steer", input: ["Additional synthetic prompt.", images.beta] },
          });
          break;
        case "unload":
          if (await step("before-unload", { input: [images.alpha], before: ["alpha"] })) {
            stage = "same-process-unload";
            const disposition = await live.unloadAndReload();
            if (disposition === "reloaded")
              await step("same-process-reload", { before: ["alpha"] });
            else {
              const result = {
                kind: "outcome",
                phase: "same-process-reload",
                classification: disposition,
                posts: 0,
              };
              record(result);
              phases.push(result);
            }
          }
          break;
        case "compact":
          if (await step("before-compaction", { input: [images.alpha], before: ["alpha"] })) {
            await step("compaction", {
              before: ["alpha"],
              action: { kind: "compact" },
              refuse: true,
            });
          }
          break;
        case "tool-bound": {
          const fixture = scenario.bound === "text-only" ? "alpha" : scenario.bound;
          await step(scenario.name, {
            calls: [ref(imageTools[0], { fixture })],
            after: [fixture],
            refuse: "continuation",
          });
          break;
        }
        case "tool-cancel":
          await step(scenario.name, {
            calls: [ref(imageTools[0], { fixture: "alpha" })],
            after: ["alpha"],
            action: { kind: "cancel", slot: 1 },
          });
          await restart("fresh-process-after-tool-cancel", ["alpha"]);
          break;
        case "cancel":
        case "crash":
          await step(scenario.name, {
            input: ["Inspect the synthetic attachment.", images.alpha],
            before: ["alpha"],
            action: { kind: scenario.name },
          });
          await restart(`fresh-process-after-${scenario.name}`, ["alpha"]);
          break;
        case "explicit-save": {
          await NodeFSP.writeFile(explicitSave, images.alpha.bytes);
          await step("save-only", { calls: [ref(imageTools[0], { save: true })] });
          stage = "explicit-checkpoint";
          const developerGit = "/Applications/Xcode.app/Contents/Developer/usr/bin/git";
          const gitPath = await NodeFSP.access(developerGit).then(
            () => developerGit,
            () => "/usr/bin/git",
          );
          const git = (...args) => {
            try {
              return NodeChildProcess.execFileSync(gitPath, args, {
                cwd,
                env: ctx.env,
                stdio: ["ignore", "pipe", "pipe"],
              });
            } catch (error) {
              record({
                kind: "explicit-git-error",
                operation: args[0] === "-c" ? "commit" : args[0],
                status: error.status,
                sandboxRefused: /operation not permitted|permission denied/i.test(
                  String(error.stderr ?? ""),
                ),
              });
              throw error;
            }
          };
          git("init", "-q");
          git("add", "--", "saved.png");
          git(
            "-c",
            "user.name=Synthetic I1",
            "-c",
            "user.email=fixture@example.invalid",
            "commit",
            "-qm",
            "Save an image fixture",
          );
          git("update-ref", "refs/checkpoints/i1-control", "HEAD");
          await NodeFSP.unlink(explicitSave);
          const fromGit = git("show", "refs/checkpoints/i1-control:saved.png");
          record({ kind: "explicit-git-control", exactMatch: fromGit.equals(images.alpha.bytes) });
          break;
        }
        default:
          throw new Error("Unknown replay case.");
      }
    }
  } catch {
    runIssue = signal.aborted ? "deadline-or-stop" : stage;
    record({ kind: "case-incomplete", stage: runIssue });
  } finally {
    await closeLive();
    await listener?.close();
    await audit.close();
    await strict.replay(ctx);
    const candidate = ctx.captures.flatMap(({ fixtureBody, public: evidence }) =>
      fixtureBody
        ? [
            {
              phase: evidence.phase,
              slot: evidence.slot,
              status: evidence.status,
              request: {
                method: evidence.method,
                path: evidence.path,
                headerNames: evidence.headerNames,
              },
              media: evidence.media,
              body: fixtureBody,
            },
          ]
        : [],
    );
    if (candidate.length) {
      await NodeFSP.writeFile(
        NodePath.join(root, `${id}.fixtures.json`),
        JSON.stringify(candidate, null, 2) + "\n",
        { mode: 0o600 },
      );
    }
    NodeFS.closeSync(log);
  }
  return {
    ...scenario,
    evidence: file,
    phases,
    captureFailures: http.filter((request) => request.captureFailed).length,
    ...(runIssue === undefined ? {} : { incompleteAt: runIssue }),
  };
}

export async function runMatrix(root, binaries, selected) {
  const matrix = scenarios().filter(
    (scenario) =>
      selected.length === 0 ||
      selected.some((name) => scenario.id === name || scenario.harness === name),
  );
  if (
    !matrix.length ||
    selected.some(
      (name) => !matrix.some((scenario) => scenario.id === name || scenario.harness === name),
    )
  ) {
    await NodeFSP.writeFile(
      NodePath.join(root, "matrix.json"),
      JSON.stringify({ invalidSelection: true }) + "\n",
    );
    return 2;
  }
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  const result = { pins, observed: {}, cases: [] };
  const save = () =>
    NodeFSP.writeFile(NodePath.join(root, "matrix.json"), JSON.stringify(result, null, 2) + "\n", {
      mode: 0o600,
    });
  const images = makeImages();
  let strict;
  try {
    for (const harness of harnesses.filter((name) =>
      matrix.some((scenario) => scenario.harness === name),
    )) {
      result.observed[harness] = await inspectPin(harness, binaries[harness]);
    }
    await save();
    strict = await strictGateway();
    for (const scenario of matrix) {
      if (controller.signal.aborted) break;
      if (!result.observed[scenario.harness].matched) {
        result.cases.push({ ...scenario, notCaptured: result.observed[scenario.harness].reason });
      } else {
        result.cases.push(
          await runScenario(
            root,
            scenario,
            binaries[scenario.harness],
            images,
            strict,
            controller.signal,
          ),
        );
      }
      await save();
    }
    return controller.signal.aborted ||
      result.cases.some(
        (entry) =>
          entry.notCaptured ||
          entry.incompleteAt ||
          entry.captureFailures ||
          entry.phases?.some((phase) => phase.classification === "unexpected-success"),
      )
      ? 1
      : 0;
  } catch (error) {
    result.stopped = "matrix-could-not-complete";
    result.errorType = error instanceof TypeError ? "TypeError" : "Error";
    await save();
    return 1;
  } finally {
    await strict?.close();
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}
