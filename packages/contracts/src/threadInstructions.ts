import * as Schema from "effect/Schema";
import { NonNegativeInt, ThreadId } from "./baseSchemas.ts";
import { ProviderDriverKind } from "./providerInstance.ts";

export const ThreadInstructionsReadInput = Schema.Struct({ threadId: ThreadId });

const ThreadInstructionSection = Schema.Struct({
  id: Schema.Literals([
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
  ]),
  channel: Schema.Literals([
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
  ]),
  conditions: Schema.Array(
    Schema.Literals([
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
    ]),
  ),
  text: Schema.String,
  utf8Bytes: NonNegativeInt,
});
export type ThreadInstructionSection = typeof ThreadInstructionSection.Type;

export const ThreadInstructionsReadResult = Schema.Struct({
  driver: ProviderDriverKind,
  source: Schema.Literals(["live-mcp-session", "resolved-settings"]),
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
