import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import { createSdkMcpServer, query, tool } from "@anthropic-ai/claude-agent-sdk";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import {
  CODEX_THREAD_CONFIG,
  buildCodexTurnStartParams,
} from "../../src/orchestration-v2/Adapters/CodexAdapterV2.ts";
import { makeClaudeQueryOptions } from "../../src/orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import { codexAppServerArgs, resolveCodexLaunchArgs } from "../../src/provider/codexLaunchArgs.ts";
import {
  CODEX_ENDPOINT_CREDENTIAL_VARIABLE,
  claudeEndpointFlagSettings,
} from "../../src/provider/providerProcessEnvironment.ts";
import { canaryMatches, dataUrl, safeId } from "./evidence.mjs";

export const pins = { codex: "0.171.0-alpha.13", claude: "2.1.330", agentSdk: "0.3.321" };
export const replyText = "The synthetic fixture completed.";
export const textCanary = "fixture-text-read-42";
const instanceId = ProviderInstanceId.make("model-gateway-native-fixture");
const sourceUrl = new URL("../../src/gateway/fixtures/", import.meta.url);

export async function v1Fixture(name) {
  return JSON.parse(await NodeFSP.readFile(new URL(name, sourceUrl), "utf8"));
}

function launch(binary, args, { cwd, env }) {
  const child = NodeChildProcess.spawn(binary, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  const exited = new Promise((resolve) => {
    child.on("error", () => {});
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  child.stdin.on("error", () => {});
  return {
    child,
    exited,
    async close(crash = false) {
      if (crash) child.kill("SIGKILL");
      else child.stdin.end();
      const terminate = setTimeout(() => child.kill("SIGTERM"), 1500);
      const kill = setTimeout(() => child.kill("SIGKILL"), 3000);
      try {
        return await exited;
      } finally {
        clearTimeout(terminate);
        clearTimeout(kill);
      }
    },
  };
}

export async function inspectPin(harness, binary) {
  if (!binary) return { matched: false, reason: "binary-missing" };
  const native = launch(binary, ["--version"], { cwd: process.cwd(), env: process.env });
  let version = "";
  native.child.stdout.on("data", (chunk) => {
    version = (version + chunk).slice(0, 256);
  });
  native.child.stderr.resume();
  const { code } = await native.close();
  const cli = version.trim();
  const matched =
    code === 0 &&
    (harness === "codex"
      ? cli === `codex-cli ${pins.codex}`
      : cli === `${pins.claude} (Claude Code)` || cli === pins.claude);
  if (!matched) return { matched, reason: "binary-version-mismatch", exit: code };
  const hash = NodeCrypto.createHash("sha256");
  for await (const chunk of NodeFS.createReadStream(binary)) hash.update(chunk);
  if (harness === "codex") return { matched, cli: pins.codex, binarySha256: hash.digest("hex") };
  const sdk = JSON.parse(
    await NodeFSP.readFile(
      new URL("../../node_modules/@anthropic-ai/claude-agent-sdk/package.json", import.meta.url),
      "utf8",
    ),
  );
  return {
    matched: sdk.version === pins.agentSdk,
    cli: pins.claude,
    agentSdk: sdk.version,
    binarySha256: hash.digest("hex"),
  };
}

function codexInput(input) {
  return input.map((part) =>
    typeof part === "string"
      ? { type: "text", text: part, text_elements: [] }
      : { type: "image", url: dataUrl(part) },
  );
}

function claudeInput(input) {
  return input.map((part) =>
    typeof part === "string"
      ? { type: "text", text: part }
      : {
          type: "image",
          source: { type: "base64", media_type: part.mime, data: part.bytes.toString("base64") },
        },
  );
}

function failureFlags(message) {
  return {
    missingSession:
      /no rollout found|no conversation found|session.*not found|no session found/i.test(message),
    sandboxRefused: /sandbox|operation not permitted|permission denied/i.test(message),
    invalidImage: /unsupported image|invalid image|not a supported image/i.test(message),
  };
}

export async function openCodex(ctx, resume) {
  const { binary, cwd, home, env, origin, credential, scenario, record, signal } = ctx;
  const { model, permission, lifetime, guard, transport, parallel } = scenario;
  const catalog = NodePath.join(home, "model-catalog.json");
  const {
    models: [template],
  } = await v1Fixture("codex-model-catalog.json");
  await NodeFSP.writeFile(
    catalog,
    JSON.stringify({
      models: [
        {
          ...template,
          slug: model,
          display_name: model,
          input_modalities: model === "glm-5.3" ? ["text"] : ["text", "image"],
          supports_parallel_tool_calls: parallel === true,
          model_messages: {
            ...template.model_messages,
            instructions_template: "Respond using only the synthetic fixture.",
          },
        },
      ],
    }),
    { mode: 0o600 },
  );
  const flags = [
    `model_catalog_json=${JSON.stringify(catalog)}`,
    "features.api_key_model_discovery=false",
    'web_search="disabled"',
    "features.multi_agent=false",
    "features.multi_agent_v2=false",
    ...(transport === "mcp" ? [`mcp_servers.fixture.url="${origin}/mcp"`] : []),
    ...(guard === "disable" ? ["features.view_image=false"] : []),
  ]
    .map((value) => `-c ${JSON.stringify(value)}`)
    .join(" ");
  const args = codexAppServerArgs(
    resolveCodexLaunchArgs(
      flags,
      {},
      { endpointUrl: `${origin}/v1`, endpointCredentialKind: "token" },
      true,
    ),
  );
  const native = launch(binary, args, {
    cwd,
    env: { ...env, CODEX_HOME: home, [CODEX_ENDPOINT_CREDENTIAL_VARIABLE]: credential },
  });
  record({ kind: "process-start", pid: native.child.pid });
  let stderr = "";
  native.child.stderr.on("data", (chunk) => {
    stderr = (stderr + chunk).slice(-12_000);
  });
  const lines = NodeReadline.createInterface({ input: native.child.stdout });
  const pending = new Map();
  let requestId = 0;
  let active;
  let closingThread;
  const send = (packet) => native.child.stdin.write(JSON.stringify(packet) + "\n");
  const request = (method, params) => {
    const id = ++requestId;
    const completion = Promise.withResolvers();
    pending.set(id, { method, ...completion });
    send({ id, method, params });
    return completion.promise;
  };
  const stop = () => native.child.kill("SIGTERM");
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();

  lines.on("line", (line) => {
    try {
      if (Buffer.byteLength(line) > 12 * 1024 * 1024) throw new Error("RPC line too large.");
      const message = JSON.parse(line);
      if (message.method === "item/tool/call" && message.id !== undefined) {
        const { tool, callId } = message.params;
        const result = ctx.toolResult(tool, "dynamic", callId);
        send({
          id: message.id,
          result: {
            success: !result.isError,
            contentItems: result.content.map((part) =>
              part.type === "image"
                ? { type: "inputImage", imageUrl: `data:${part.mimeType};base64,${part.data}` }
                : { type: "inputText", text: part.text },
            ),
          },
        });
        return;
      }
      if (message.id !== undefined && message.method) {
        const method = [
          "mcpServer/elicitation/request",
          "item/tool/requestApproval",
          "item/permissions/requestApproval",
          "item/tool/requestUserInput",
        ].includes(message.method)
          ? message.method
          : "<other>";
        record({ kind: "unhandled-native-request", method });
        send({
          id: message.id,
          error: { code: -32601, message: "Outside synthetic replay scope." },
        });
        return;
      }
      if (message.method === "item/started" && message.params.item.type === "mcpToolCall") {
        record({ kind: "native-event", event: "mcpToolCall-started" });
      }
      const waits = pending.get(message.id);
      if (waits && !message.method) {
        pending.delete(message.id);
        if (message.error) {
          record({
            kind: "rpc-refused",
            method: waits.method,
            code: message.error.code,
            ...failureFlags(message.error.message ?? ""),
          });
          waits.reject(new Error("Native RPC refused."));
        } else waits.resolve(message.result);
      }
      if (message.method === "item/completed") {
        const item = message.params.item;
        if (item.type === "agentMessage" && active)
          active.replySeen ||= item.text.includes(replyText);
        if (
          item.type === "imageView" ||
          item.type === "contextCompaction" ||
          item.type === "mcpToolCall"
        ) {
          record({
            kind: "native-event",
            event: item.type,
            matches: canaryMatches(Buffer.from(line), ctx.imagePatterns),
          });
        }
      }
      if (message.method === "thread/closed" && message.params?.threadId === closingThread?.id) {
        closingThread.done.resolve();
      }
      if (message.method === "turn/completed" && active) {
        const status = message.params.turn.status;
        active.done.resolve({
          terminal: ["completed", "failed", "interrupted"].includes(status) ? status : "other",
          replySeen: active.replySeen,
        });
      }
    } catch {
      record({ kind: "rpc-invalid" });
      stop();
    }
  });

  const exited = native.exited.then((outcome) => {
    for (const entry of pending.values()) entry.reject(new Error("Codex exited."));
    pending.clear();
    active?.done.resolve({ terminal: "process-exit", replySeen: false });
    record({ kind: "process-exit", ...outcome, ...failureFlags(stderr) });
  });

  async function close(crash = false) {
    signal.removeEventListener("abort", stop);
    await native.close(crash);
    await exited;
    lines.close();
  }

  try {
    await request("initialize", {
      clientInfo: { name: "gateway-replay", version: "1.0.0" },
      capabilities: { experimentalApi: true },
    });
    send({ method: "initialized" });
    const catalogList = await request("model/list", {});
    const listed = catalogList.data?.find((entry) => entry.model === model);
    record({
      kind: "catalog",
      modelFound: listed !== undefined,
      inputModalities: listed?.inputModalities?.filter(
        (value) => value === "image" || value === "text",
      ),
    });
    const sandbox =
      { "full-access": "danger-full-access", "approval-required": "read-only" }[permission] ??
      "workspace-write";
    const params = {
      cwd,
      model,
      modelProvider: "t3_instance_endpoint",
      sandbox,
      approvalPolicy: "never",
      config: CODEX_THREAD_CONFIG,
    };
    const { thread } = await (resume
      ? request("thread/resume", { ...params, threadId: resume })
      : request("thread/start", {
          ...params,
          ephemeral: lifetime === "process",
          ...(transport === "dynamic"
            ? {
                dynamicTools: ctx.tools.map(({ name, description, inputSchema }) => ({
                  type: "function",
                  name,
                  description,
                  inputSchema,
                })),
              }
            : {}),
        }));
    const id = thread.id;
    record({
      kind: "session",
      sameNativeId: resume === undefined ? null : resume === id,
      reportedEphemeral: typeof thread.ephemeral === "boolean" ? thread.ephemeral : null,
    });
    if (resume && id !== resume) throw new Error("Native resume used a different thread.");
    return {
      id,
      close,
      async unloadAndReload() {
        closingThread = { id, done: Promise.withResolvers() };
        try {
          const { status } = await request("thread/unsubscribe", { threadId: id });
          const unsubscribed = status === "unsubscribed";
          record({ kind: "unsubscribe", unsubscribed });
          if (!unsubscribed) return "not-unloaded";
          await Promise.race([
            closingThread.done.promise,
            exited.then(() => {
              throw new Error("Codex exited before thread/closed.");
            }),
          ]);
          record({ kind: "native-event", event: "thread/closed" });
          try {
            const resumed = await request("thread/resume", { ...params, threadId: id });
            const sameNativeId = resumed.thread.id === id;
            record({ kind: "session", sameNativeId });
            return sameNativeId ? "reloaded" : "wrong-native-id";
          } catch {
            return "resume-refused";
          }
        } finally {
          closingThread = undefined;
        }
      },
      async turn(input, action) {
        const done = Promise.withResolvers();
        active = { done, replySeen: false };
        try {
          if (action?.kind === "compact") {
            await request("thread/compact/start", { threadId: id });
          } else {
            const params = await Effect.runPromise(
              buildCodexTurnStartParams({
                nativeThreadId: id,
                codexInput: codexInput(input),
                modelSelection: { instanceId, model },
                runtimePolicy: { cwd, runtimeMode: permission, interactionMode: "default" },
              }),
            );
            const result = await request("turn/start", params);
            if (action) {
              const held = await ctx.waitForHeldPost();
              if (action.kind === "steer") {
                await request("turn/steer", {
                  threadId: id,
                  expectedTurnId: result.turn.id,
                  input: codexInput(action.input),
                });
                record({ kind: "steer-accepted" });
                held.release();
              } else if (action.kind === "cancel") {
                await request("turn/interrupt", { threadId: id, turnId: result.turn.id });
              } else await close(true);
            }
          }
          return await done.promise;
        } finally {
          active = undefined;
        }
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function openClaude(ctx, resume) {
  const { binary, cwd, home, env, origin, credential, scenario, record, signal } = ctx;
  const { model, permission, lifetime, guard } = scenario;
  const id = resume ?? NodeCrypto.randomUUID();
  const flags = claudeEndpointFlagSettings({
    endpointUrl: origin,
    endpointCredentialKind: "token",
    endpointCredential: Redacted.make(credential),
  });
  const switches = {
    CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: "1",
    CLAUDE_CODE_DISABLE_THINKING: "1",
  };
  const environment = {
    ...env,
    CLAUDE_CONFIG_DIR: home,
    CLAUDE_CODE_ENTRYPOINT: "t3-code",
    ...switches,
  };
  let pending = Promise.withResolvers();
  let accepting = true;
  const queue = [];
  let active;
  let native;
  let shutdown;
  let stderr = "";
  let ended = false;
  async function* prompts() {
    for (;;) {
      if (!accepting) return;
      if (queue.length > 0) {
        yield queue.shift();
      } else {
        await pending.promise;
        pending = Promise.withResolvers();
      }
    }
  }
  function send(input) {
    if (ended) throw new Error("SDK query already closed.");
    queue.push({
      type: "user",
      uuid: NodeCrypto.randomUUID(),
      message: { role: "user", content: input },
      parent_tool_use_id: null,
      session_id: id,
    });
    pending.resolve();
  }

  const mcp = createSdkMcpServer({
    name: "fixture",
    tools: ctx.tools.map(({ name, description }) =>
      tool(name, description, {}, async () => ctx.toolResult(name, "sdk-mcp")),
    ),
  });
  const options = makeClaudeQueryOptions({
    nativeThreadId: id,
    resume: resume !== undefined,
    title: "Synthetic replay",
    cwd,
    modelSelection: { instanceId, model },
    modelCatalog: {
      models: [
        {
          model: {
            slug: model,
            name: model,
            supportsTextGeneration: false,
            capabilities: { optionDescriptors: [] },
          },
          runtime: {},
          compatibility: {},
        },
      ],
    },
    environment,
    pinTierModelsToSelected: true,
    toolSearchOverride: "true",
    permissionMode: permission,
    allowDangerouslySkipPermissions: permission === "bypassPermissions",
    disallowedTools: ["Agent", "Task", ...(guard === "disable" ? ["Read"] : [])],
    canUseTool: async (name, input) => {
      const knownRead = name === "Read" && [ctx.source, ctx.textFile].includes(input.file_path);
      return knownRead || ctx.tools.some((item) => name === `mcp__fixture__${item.name}`)
        ? { behavior: "allow", updatedInput: input }
        : { behavior: "deny", message: "Only synthetic replay tools are allowed." };
    },
    mcpServers: { fixture: mcp },
  });
  const publicEnvironment = { ...options.settings?.env, ...flags.env, ...switches };
  const abortController = new AbortController();
  const stop = () => abortController.abort();
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();
  const q = query({
    prompt: prompts(),
    options: {
      ...options,
      pathToClaudeCodeExecutable: binary,
      settingSources: [],
      persistSession: lifetime === "durable",
      maxTurns: 4,
      settings: { ...options.settings, apiKeyHelper: flags.apiKeyHelper, env: publicEnvironment },
      abortController,
      spawnClaudeCodeProcess: (spawnOptions) => {
        if (native || spawnOptions.command !== binary || spawnOptions.cwd !== cwd) {
          throw new Error("Unexpected SDK child launch.");
        }
        native = launch(binary, spawnOptions.args, { cwd, env: spawnOptions.env });
        record({ kind: "process-start", pid: native.child.pid });
        native.child.stderr.on("data", (chunk) => {
          stderr = (stderr + chunk).slice(-12_000);
        });
        return native.child;
      },
      hooks: {
        ...options.hooks,
        PreToolUse: [
          {
            matcher: "Read",
            hooks: [
              async (hook) => {
                const imageSource = hook.tool_input?.file_path === ctx.source;
                const textSource = hook.tool_input?.file_path === ctx.textFile;
                const deny = (!imageSource && !textSource) || (guard === "hook" && imageSource);
                await ctx.audit.snapshot("before-native-read");
                record({
                  kind: "pre-tool",
                  tool: "Read",
                  imageSource,
                  textSource,
                  deny,
                  callId: safeId(ctx.ids, hook.tool_use_id),
                });
                return deny
                  ? {
                      hookSpecificOutput: {
                        hookEventName: "PreToolUse",
                        permissionDecision: "deny",
                        permissionDecisionReason: "Synthetic image read refused.",
                      },
                    }
                  : {};
              },
            ],
          },
        ],
        PostToolUse: [
          {
            matcher: "Read",
            hooks: [
              async (hook) => {
                await ctx.audit.snapshot("after-native-read");
                record({
                  kind: "post-tool",
                  tool: "Read",
                  callId: safeId(ctx.ids, hook.tool_use_id),
                });
                return {};
              },
            ],
          },
        ],
      },
    },
  });

  const consumed = (async () => {
    try {
      for await (const message of q) {
        if (message.type === "system" && message.subtype === "init") {
          record({
            kind: "session",
            sameNativeId: resume === undefined ? null : resume === message.session_id,
            readAdvertised: message.tools?.includes("Read") ?? null,
          });
          if (resume && resume !== message.session_id)
            throw new Error("SDK resume used a different thread.");
        }
        if (
          message.type === "user" &&
          Array.isArray(message.message?.content) &&
          message.message.content.some((part) => part.type === "tool_result")
        ) {
          record({
            kind: "native-event",
            event: "sdk-tool-result",
            matches: canaryMatches(Buffer.from(JSON.stringify(message)), ctx.imagePatterns),
          });
        }
        if (message.type === "result" && active) {
          const subtype = message.subtype;
          active.resolve({
            terminal: subtype === "success" && !message.is_error ? "success" : "failed",
            replySeen: typeof message.result === "string" && message.result.includes(replyText),
            sameNativeId: message.session_id === id,
          });
        }
      }
    } catch (error) {
      record({ kind: "sdk-closed", ...failureFlags(error?.message ?? "") });
    } finally {
      ended = true;
      active?.resolve({ terminal: "process-exit", replySeen: false });
    }
  })();

  function close(crash = false) {
    shutdown ??= (async () => {
      signal.removeEventListener("abort", stop);
      accepting = false;
      pending.resolve();
      if (crash) native?.child.kill("SIGKILL");
      q.close();
      if (native)
        record({ kind: "process-exit", ...(await native.close(crash)), ...failureFlags(stderr) });
      await consumed;
    })();
    return shutdown;
  }

  try {
    await q.applyFlagSettings({ env: { ...publicEnvironment, ...flags.secretEnv } });
    return {
      id,
      close,
      async turn(input, action) {
        const done = Promise.withResolvers();
        active = done;
        try {
          send(action?.kind === "compact" ? "/compact" : claudeInput(input));
          if (action && action.kind !== "compact") {
            const held = await ctx.waitForHeldPost();
            if (action.kind === "steer") {
              send(claudeInput(action.input));
              record({ kind: "steer-sent" });
              held.release();
            } else if (action.kind === "cancel") {
              await q.interrupt();
              done.resolve({ terminal: "interrupted", replySeen: false });
            } else await close(true);
          }
          return await done.promise;
        } finally {
          active = undefined;
        }
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
