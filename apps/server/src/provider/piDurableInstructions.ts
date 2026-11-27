import {
  PI_DURABLE_INSTRUCTION_MAX_PARTS,
  PI_DURABLE_INSTRUCTION_PART_CHARS,
  PiDurableInstructionSections,
  type PiDurableBinding,
} from "@t3tools/contracts/piDurableHost";
import type {
  ProviderAdapterV2RuntimePolicy,
  ProviderAdapterV2TurnInput,
} from "@t3tools/provider-core/server/ProviderAdapter";
import {
  T3_CODE_BROWSER_TOOL_INSTRUCTIONS,
  T3_CODE_DEFAULT_MODE_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  t3OrchestrationInstructions,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import {
  buildRuntimeInstructions,
  buildWorkspaceInstructions,
  PULL_REQUEST_LINKING_INSTRUCTIONS,
  T3_CODING_AGENT_IDENTITY,
} from "@t3tools/provider-core/server/runtimeInstructions";
import { HostError, type PiDurablePeer } from "@t3tools/provider-pi-durable/server";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { requestPiDurableHost } from "./piDurableInstanceModelConfig.ts";

type Name = PiDurableInstructionSections[number]["name"];
interface InstructionInput extends Pick<
  ProviderAdapterV2TurnInput,
  "appContext" | "activePrompts"
> {
  readonly date: string;
  readonly cwd: string;
  readonly policy: ProviderAdapterV2RuntimePolicy;
  readonly model: string;
  readonly modelName?: string;
  readonly reasoningEffort?: string;
  readonly projectRules?: string;
  readonly capabilities?: {
    readonly mcp: boolean;
    readonly browser?: boolean;
    readonly device?: boolean;
    readonly linking?: boolean;
    readonly pullRequests?: boolean;
    readonly apps?: boolean;
  };
}

export function assemblePiDurableInstructions(
  input: InstructionInput,
): PiDurableInstructionSections {
  const { capabilities, policy } = input;
  const mcp = capabilities?.mcp === true;
  const browser = mcp && capabilities.browser === true;
  const orchestration = mcp
    ? t3OrchestrationInstructions(capabilities.linking === true, browser)
    : undefined;
  const workspace = { cwd: input.cwd, workspace: policy.workspace };
  const sections: ReadonlyArray<readonly [Name, string | undefined]> = [
    ["role", T3_CODING_AGENT_IDENTITY],
    [
      "runtime",
      buildRuntimeInstructions({
        harness: "Pi Durable",
        model: input.model,
        modelName: input.modelName,
        reasoningEffort: input.reasoningEffort,
        pullRequestLinking: false,
      }),
    ],
    ["workspace", buildWorkspaceInstructions(workspace)],
    [
      "execution",
      JSON.stringify({
        cwd: input.cwd,
        date: input.date,
        runtimeMode: policy.runtimeMode,
        interactionMode: policy.interactionMode,
        maxRuntimeMode: policy.maxRuntimeMode,
      }),
    ],
    [
      "interaction",
      policy.interactionMode === "default" ? T3_CODE_DEFAULT_MODE_INSTRUCTIONS : undefined,
    ],
    ["project-rules", input.projectRules],
    [
      "orchestration",
      orchestration !== undefined && capabilities?.device === true
        ? `${orchestration}\n${T3_CODE_DEVICE_TOOL_INSTRUCTIONS}\n`
        : orchestration,
    ],
    [
      "pull-request-linking",
      mcp && capabilities.pullRequests === true ? PULL_REQUEST_LINKING_INSTRUCTIONS : undefined,
    ],
    ["browser", browser ? T3_CODE_BROWSER_TOOL_INSTRUCTIONS : undefined],
    [
      "app-context",
      mcp && capabilities.apps === true
        ? input.appContext?.map(({ text }) => text).join("\n\n")
        : undefined,
    ],
    ["active-prompts", input.activePrompts],
  ];
  return sections.flatMap(([name, text]) => (text?.trim() ? [{ name, text }] : []));
}

const encodeSections = Schema.encodeOption(Schema.fromJsonString(PiDurableInstructionSections));

/** @public */
export const stagePiDurableInstructions = Effect.fn("PiDurableInstructions.stage")(function* (
  peer: PiDurablePeer,
  binding: PiDurableBinding,
  revision: string,
  input: InstructionInput,
) {
  const encoded = encodeSections(assemblePiDurableInstructions(input));
  if (Option.isNone(encoded)) return yield* new HostError({ code: "instruction-unavailable" });
  const count = Math.ceil(encoded.value.length / PI_DURABLE_INSTRUCTION_PART_CHARS);
  if (count > PI_DURABLE_INSTRUCTION_MAX_PARTS) {
    return yield* new HostError({ code: "frame-limit" });
  }
  for (let index = 0; index < count; index++) {
    const start = PI_DURABLE_INSTRUCTION_PART_CHARS * index;
    yield* requestPiDurableHost(peer, {
      method: "stage-instructions",
      body: {
        binding,
        revision,
        index,
        count,
        text: encoded.value.slice(start, start + PI_DURABLE_INSTRUCTION_PART_CHARS),
      },
    });
  }
  return revision;
});
