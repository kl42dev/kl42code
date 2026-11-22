import * as Schema from "effect/Schema";
import { NonNegativeInt, ThreadId } from "./baseSchemas.ts";
import { ProviderDriverKind } from "./providerInstance.ts";

export const ThreadInstructionsReadInput = Schema.Struct({ threadId: ThreadId });

export const THREAD_INSTRUCTION_IDS = [
  "orchestration.core",
  "orchestration.threads",
  "orchestration.preview",
  "runtime-info",
  "pull-request-linking",
  "workspace-folders",
  "browser",
  "devices",
  "claude.background-wait",
  "claude.send-to-user",
  "claude.subagent-devices",
  "cursor.background-wait",
  "opencode.background-wait",
  "acp.interaction-mode",
  "acp.mcp-fallback",
] as const;
export type ThreadInstructionId = (typeof THREAD_INSTRUCTION_IDS)[number];

export const THREAD_INSTRUCTION_CHANNELS = [
  "system-prompt-append",
  "session-system-prompt-append",
  "subagent-context",
  "additional-context",
  "prompt-system",
  "session-instructions",
  "wrapped-user-prompt",
  "appended-user-prompt",
  "prompt-text-block",
  "extension-system-prompt",
] as const;
export type ThreadInstructionChannel = (typeof THREAD_INSTRUCTION_CHANNELS)[number];

export const THREAD_INSTRUCTION_CONDITIONS = [
  "always",
  "provider",
  "t3-mcp",
  "enableAgentBrowserAccess",
  "enableDeviceSupport",
  "enableAgentDeviceAccess",
  "linkedEnvironmentsEnabled",
  "interaction-mode.default",
  "interaction-mode.plan",
  "workspace-folders",
] as const;
export type ThreadInstructionCondition = (typeof THREAD_INSTRUCTION_CONDITIONS)[number];

const ThreadInstructionSection = Schema.Struct({
  id: Schema.String,
  channel: Schema.String,
  conditions: Schema.Array(Schema.String),
  text: Schema.String,
  utf8Bytes: NonNegativeInt,
});
export type ThreadInstructionSection = typeof ThreadInstructionSection.Type;

export const THREAD_INSTRUCTIONS_SOURCES = ["live-mcp-session", "resolved-settings"] as const;
export type ThreadInstructionsSource = (typeof THREAD_INSTRUCTIONS_SOURCES)[number];

export const ThreadInstructionsReadResult = Schema.Struct({
  driver: ProviderDriverKind,
  source: Schema.String,
  sections: Schema.Array(ThreadInstructionSection),
});
export type ThreadInstructionsReadResult = typeof ThreadInstructionsReadResult.Type;

export class ThreadInstructionsReadError extends Schema.TaggedError<
  ThreadInstructionsReadError,
  { readonly brand: unique symbol }
>()("ThreadInstructionsReadError", {
  threadId: ThreadId,
  reason: Schema.Literals(["thread", "provider", "workspace"]),
}) {
  override get message(): string {
    return `Could not resolve ${this.reason} for thread instructions.`;
  }
}
