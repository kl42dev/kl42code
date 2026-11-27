import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { defaultInstanceIdForDriver } from "@t3tools/contracts";
import { buildAcpPromptInstructions } from "@t3tools/provider-acp/server/adapter";
import {
  T3_INSTRUCTION_DRIVERS,
  type T3AcpInstructionState,
  t3ExtensionSystemPrompt,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import type { ProviderAdapterV2RuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";
import { buildCursorPrompt } from "@t3tools/provider-cursor/testing";
import { buildMuseRuntimePrompt } from "@t3tools/provider-muse/server";
import {
  buildOpenCodeOrchestrationSystemPrompt,
  buildOpenCodePromptSystem,
} from "@t3tools/provider-opencode/server";
import { buildOpenCode2Instructions } from "@t3tools/provider-opencode/server/v2/adapter";
import { PI_DURABLE_DRIVER } from "@t3tools/provider-pi-durable/server";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";

import { ANTIGRAVITY_SESSION_SYSTEM_PROMPT_APPEND } from "../orchestration-v2/Adapters/AntigravityAdapterV2.ts";
import {
  CLAUDE_PROVIDER,
  makeClaudeQueryOptions,
} from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import {
  buildCodexTurnStartParams,
  CODEX_DRIVER_KIND,
} from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import { antigravitySessionMeta } from "./acp/AntigravityAcpSupport.ts";
import { BUILT_IN_DRIVERS } from "./builtInDrivers.ts";
import { assemblePiDurableInstructions } from "./piDurableInstructions.ts";

const prompt = "Check the workspace.";
const activePrompts = "Fixture active prompts.";
const model = "gpt-5.4";
const runtimePolicy = {
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: "/work/app",
  workspace: {
    folders: [{ name: "Café", path: "/work/café", isGitRepository: true }],
    extraRoots: ["/work/café"],
  },
} as const satisfies ProviderAdapterV2RuntimePolicy;

const renderClaude = async (
  driver: typeof CLAUDE_PROVIDER | typeof T3_INSTRUCTION_DRIVERS.omlx,
  hasT3Mcp: boolean,
) => {
  const { systemPrompt, hooks } = makeClaudeQueryOptions({
    driver,
    modelSelection: { instanceId: defaultInstanceIdForDriver(driver), model: "claude-opus-5-5" },
    nativeThreadId: "fixture",
    resume: false,
    cwd: runtimePolicy.cwd,
    workspace: runtimePolicy.workspace,
    ...(hasT3Mcp
      ? { mcpServers: { "t3-code": { type: "http", url: "http://127.0.0.1/mcp" } } }
      : {}),
    deviceToolsAvailable: hasT3Mcp,
    linkedEnvironmentsEnabled: hasT3Mcp,
  });
  if (typeof systemPrompt !== "object" || !("append" in systemPrompt))
    throw new Error("Expected Claude's system prompt append");
  const subagent = await hooks?.SubagentStart?.[0]?.hooks[0]?.(
    {
      hook_event_name: "SubagentStart",
      session_id: "fixture",
      transcript_path: "/work/app/transcript",
      cwd: runtimePolicy.cwd,
      agent_id: "fixture-subagent",
      agent_type: "general-purpose",
    },
    undefined,
    { signal: new AbortController().signal },
  );
  const output =
    subagent && "hookSpecificOutput" in subagent ? subagent.hookSpecificOutput : undefined;
  return [
    systemPrompt.append,
    output?.hookEventName === "SubagentStart" ? output.additionalContext : undefined,
  ];
};

const renderCodex = (hasT3Mcp: boolean) =>
  buildCodexTurnStartParams({
    nativeThreadId: "fixture",
    codexInput: [{ type: "text", text: prompt }],
    modelSelection: {
      instanceId: defaultInstanceIdForDriver(CODEX_DRIVER_KIND),
      model,
      options: [{ id: "reasoningEffort", value: "high" }],
    },
    runtimePolicy,
    hasT3Mcp,
    deviceToolsAvailable: true,
    browserToolsAvailable: true,
    linkedEnvironmentsEnabled: true,
  }).pipe(Effect.map(({ additionalContext }) => Object.entries(additionalContext ?? {})));

const renderOpenCode = (generation: "v1" | "v2", hasT3Mcp: boolean) => {
  const tools = { hasT3Mcp, device: true, linkedEnvironmentsEnabled: true };
  return generation === "v2"
    ? buildOpenCode2Instructions({ ...tools, model, runtimePolicy, activePrompts })
    : buildOpenCodePromptSystem({
        orchestrationSystemPrompt: buildOpenCodeOrchestrationSystemPrompt(tools),
        model,
        runtimePolicy,
        activePrompts,
      });
};

const acpDrivers = [
  [T3_INSTRUCTION_DRIVERS.antigravity, "Antigravity"],
  [T3_INSTRUCTION_DRIVERS.grok, "Grok"],
  [T3_INSTRUCTION_DRIVERS.kiro, "Kiro"],
  [T3_INSTRUCTION_DRIVERS.fx, "fx"],
  [T3_INSTRUCTION_DRIVERS.acpRegistry, "acpRegistry"],
] as const;

const renderAcp = (
  [driver, acpHarness]: (typeof acpDrivers)[number],
  stage: "first" | "held" | "compacted",
) => {
  const sessionPullRequestLinking = driver === T3_INSTRUCTION_DRIVERS.antigravity;
  const state = {
    interactionMode: "plan",
    hasT3Mcp: true,
    hasBrowserTools: true,
    hasDeviceTools: true,
    linkedEnvironmentsEnabled: true,
    activePrompts,
  } as const satisfies T3AcpInstructionState;
  const input = {
    driver,
    overrides: { acpHarness, sessionPullRequestLinking },
    prompt,
    isNativeSlashCommand: false,
    trimPrompt: sessionPullRequestLinking,
    state,
    model,
    runtimePolicy,
  };
  const first = buildAcpPromptInstructions({
    ...input,
    previousState: undefined,
    previousRuntime: undefined,
    compacted: false,
  });
  const sent =
    stage === "first"
      ? first
      : buildAcpPromptInstructions({
          ...input,
          previousState: state,
          previousRuntime: first.runtimeInstructions,
          compacted: stage === "compacted",
        });
  const nativeAppend = sessionPullRequestLinking
    ? antigravitySessionMeta(
        {
          protocolVersion: 1,
          agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } },
        },
        ANTIGRAVITY_SESSION_SYSTEM_PROMPT_APPEND,
      )
    : undefined;
  return [nativeAppend, sent.promptText, sent.runtimeInstructions];
};

const renderCursor = (stage: "first" | "held" | "device-resend") => {
  const input = {
    prompt,
    hasT3Mcp: true,
    hasDeviceTools: true,
    linkedEnvironmentsEnabled: true,
    model,
    runtimePolicy,
    activePrompts,
    interrupted: undefined,
  };
  const first = buildCursorPrompt({
    ...input,
    delivered: { orchestration: false, device: false, backgroundWait: false, runtime: undefined },
  });
  if (stage === "first") return first.text;
  return buildCursorPrompt({
    ...input,
    delivered: {
      orchestration: true,
      device: stage === "held",
      backgroundWait: true,
      activePrompts,
      runtime: first.runtimeInstructions,
    },
  }).text;
};

const cases = [
  ...[false, true].flatMap((hasT3Mcp) => {
    const attachment = hasT3Mcp ? "attached" : "detached";
    return [
      ...[CLAUDE_PROVIDER, T3_INSTRUCTION_DRIVERS.omlx].map((driver) => ({
        driver,
        name: attachment,
        render: Effect.promise(() => renderClaude(driver, hasT3Mcp)),
      })),
      { driver: CODEX_DRIVER_KIND, name: attachment, render: renderCodex(hasT3Mcp) },
      ...(["v1", "v2"] as const).map((generation) => ({
        driver: T3_INSTRUCTION_DRIVERS.opencode,
        name: `${generation}-${attachment}`,
        render: Effect.sync(() => renderOpenCode(generation, hasT3Mcp)),
      })),
    ];
  }),
  ...acpDrivers.flatMap((flavor) =>
    (["first", "held", "compacted"] as const).map((stage) => ({
      driver: flavor[0],
      name: stage,
      render: Effect.sync(() => renderAcp(flavor, stage)),
    })),
  ),
  ...(["first", "held", "device-resend"] as const).map((stage) => ({
    driver: T3_INSTRUCTION_DRIVERS.cursor,
    name: stage,
    render: Effect.sync(() => renderCursor(stage)),
  })),
  {
    driver: T3_INSTRUCTION_DRIVERS.muse,
    name: "selected-model",
    render: Effect.sync(() =>
      buildMuseRuntimePrompt({ model, reasoningEffort: "high", runtimePolicy }),
    ),
  },
  {
    driver: T3_INSTRUCTION_DRIVERS.muse,
    name: "no-model",
    render: Effect.sync(() =>
      buildMuseRuntimePrompt({
        model: undefined,
        reasoningEffort: undefined,
        runtimePolicy: { ...runtimePolicy, cwd: null, workspace: undefined },
      }),
    ),
  },
  ...[T3_INSTRUCTION_DRIVERS.omp, T3_INSTRUCTION_DRIVERS.pi].flatMap((driver) =>
    [false, true].map((linked) => ({
      driver,
      name: linked ? "linked" : "local",
      render: Effect.sync(() => t3ExtensionSystemPrompt(driver, linked)),
    })),
  ),
  {
    driver: PI_DURABLE_DRIVER,
    name: "coding-only",
    render: Effect.sync(() =>
      assemblePiDurableInstructions({
        date: "2026-11-23",
        cwd: runtimePolicy.cwd,
        policy: runtimePolicy,
        model: "openai-compatible/synthetic",
        activePrompts,
      }),
    ),
  },
];

const expected: Readonly<Record<string, string>> = {
  "claudeAgent/detached": "6b1f9302856009308f3119a5c8299b8cae7a06c109cce524d3ac3b8903acda28",
  "omlx/detached": "6b1f9302856009308f3119a5c8299b8cae7a06c109cce524d3ac3b8903acda28",
  "codex/detached": "df00d7f92c37b3d314a4cd7cf91c969184d843a85c7163c0a3820884b9478ba5",
  "opencode/v1-detached": "9cc406326bf6f3b8b5db69454225fd2b9ad06dd1eb1e1656b29c92486a09c2b8",
  "opencode/v2-detached": "9cc406326bf6f3b8b5db69454225fd2b9ad06dd1eb1e1656b29c92486a09c2b8",
  "claudeAgent/attached": "3eda252c01edbecdec860f40360070bd47ffcfd0f11ff6642b61111578265e77",
  "omlx/attached": "3eda252c01edbecdec860f40360070bd47ffcfd0f11ff6642b61111578265e77",
  "codex/attached": "36c898ca77e9771d117ed7b1ec4e4033cb459fd3b109cc03f641cfa9071a6338",
  "opencode/v1-attached": "b2c140b68f076f46bf813740125b20cdd32466d3569f7e23bba736b5241d739e",
  "opencode/v2-attached": "73df65aba62c2ccd44da56c3bc62670e770ff5999ca7a70dc2668e89e8c70b8d",
  "antigravity/first": "0c379efded2003c8681d974b0a8546e76fd3198b0f20423b366bc09afd4308bd",
  "antigravity/held": "9e07dc5183259e37bc3f94328cb35f3ffb2b51219b2b56d4c3adf3b2650ff7b5",
  "antigravity/compacted": "0c379efded2003c8681d974b0a8546e76fd3198b0f20423b366bc09afd4308bd",
  "grok/first": "2811e8046e8ccce2ce3a1721fc876917acd041ae2c73dcaf5b72f2529122c02f",
  "grok/held": "7f0515173b54266547eedf13e87f7c985efabf338b361342b0d794d1409a8577",
  "grok/compacted": "2811e8046e8ccce2ce3a1721fc876917acd041ae2c73dcaf5b72f2529122c02f",
  "kiro/first": "1d70a624d8607659ccf33756fbf06f1a93ce044d517ea4cd2dd88bbc1441532e",
  "kiro/held": "7f0515173b54266547eedf13e87f7c985efabf338b361342b0d794d1409a8577",
  "kiro/compacted": "1d70a624d8607659ccf33756fbf06f1a93ce044d517ea4cd2dd88bbc1441532e",
  "fx/first": "e20153bf75953e7eef67e0eede4f18b8edb53f9bbe408ae5bae4ad39f1db1c50",
  "fx/held": "7f0515173b54266547eedf13e87f7c985efabf338b361342b0d794d1409a8577",
  "fx/compacted": "e20153bf75953e7eef67e0eede4f18b8edb53f9bbe408ae5bae4ad39f1db1c50",
  "acpRegistry/first": "355aac307a478abcaf3f839ecc2e8698871e9386e34457b04a9f8c39dc8983d4",
  "acpRegistry/held": "7f0515173b54266547eedf13e87f7c985efabf338b361342b0d794d1409a8577",
  "acpRegistry/compacted": "355aac307a478abcaf3f839ecc2e8698871e9386e34457b04a9f8c39dc8983d4",
  "cursor/first": "5f5d953901e0920fc60d1471eb0629d07f2f86f97b9190a3bbed1355da035068",
  "cursor/held": "d77564f5abaea984baabd46b5d6aa7bb677d9d21bc2edb3093bd7f532f712f9a",
  "cursor/device-resend": "2f3beb87e36574e9709481d7d4c7613f40608ab4c906c7e483265352896db396",
  "muse/selected-model": "19ae088579ddebbb3f4bac5ff3da79763483da6d14c9a02aea4f4e1b0d609a6f",
  "muse/no-model": "3d3c560754734e31bd79d9e4a90691f1b6f6293874f46abb4f235f098b8a5488",
  "omp/local": "28780cf6a89ab1eddded34929849a76dbcd2f0a803555af5b6a318939e41d9ce",
  "omp/linked": "8bda8b68ce98795231ed4ce92f6b1cd298e012999473263db4c602339ad42df9",
  "pi/local": "4a61d48d8e404c2016606c8a0203c8df28582bda35d2ca7dbd9f525d1c9cc20f",
  "pi/linked": "cc7b7e496a6e79ebcbfec5747e24cbe3e2835506260a7b32407bcb4003fe0f73",
  "piDurable/coding-only": "2e781774b944061f81a95f02d9d5d077f8fdb442d25b324c378d1a9ddc6bc7ef",
};

it("pins every registered production driver", () => {
  assert.sameMembers(
    [...new Set(cases.map(({ driver }) => driver))],
    BUILT_IN_DRIVERS.map(({ driverKind }) => driverKind),
  );
});

// A failure means model-facing text changed and the evals named in evals/README.md apply.
// After reviewing an intentional text change, copy the actual digest from the test failure.
it.effect.each(cases)(
  "preserves the delivered instruction bytes for $driver/$name",
  ({ driver, name, render }) =>
    Effect.gen(function* () {
      const crypto = yield* Digest.Digest;
      const payload = yield* render;
      const bytes = new TextEncoder().encode(JSON.stringify(payload));
      assert.equal(
        Hex.encode(yield* crypto.digest(Digest.sha256, bytes)),
        expected[`${driver}/${name}`],
      );
    }).pipe(Effect.provide(NodeCrypto.layer)),
);
