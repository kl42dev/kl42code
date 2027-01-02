import {
  ProviderDriverKind,
  type ProviderInteractionMode,
  type ThreadInstructionChannel,
  type ThreadInstructionCondition,
  type ThreadInstructionId,
} from "@t3tools/contracts";
import {
  buildWorkspaceInstructions,
  PULL_REQUEST_LINKING_INSTRUCTIONS,
  runtimeInfoText,
  type T3RuntimeInstructionInput,
} from "./runtimeInstructions.ts";

function instructionDriver<const Kind extends string>(kind: Kind) {
  return ProviderDriverKind.make(kind) as ProviderDriverKind & Kind;
}

export const T3_INSTRUCTION_DRIVERS = {
  claudeAgent: instructionDriver("claudeAgent"),
  omlx: instructionDriver("omlx"),
  codex: instructionDriver("codex"),
  opencode: instructionDriver("opencode"),
  cursor: instructionDriver("cursor"),
  muse: instructionDriver("muse"),
  antigravity: instructionDriver("antigravity"),
  grok: instructionDriver("grok"),
  kiro: instructionDriver("kiro"),
  fx: instructionDriver("fx"),
  acpRegistry: instructionDriver("acpRegistry"),
  omp: instructionDriver("omp"),
  pi: instructionDriver("pi"),
} as const;
export type T3InstructionDriver =
  (typeof T3_INSTRUCTION_DRIVERS)[keyof typeof T3_INSTRUCTION_DRIVERS];

export function isT3InstructionDriver(driver: ProviderDriverKind): driver is T3InstructionDriver {
  return Object.values(T3_INSTRUCTION_DRIVERS).some((kind) => kind === driver);
}

// Codex truncates entries over 4,000 bytes; keep each section self-contained and below that limit.
const T3_CODE_ORCHESTRATION_SECTIONS = [
  `## T3 Code orchestration

Ordinary coding tasks need no T3 tools.

- Subagents: use your native tool when the child uses your provider, a model it offers and no settings beyond yours (Claude \`Agent\`, \`run_in_background:false\`; Codex \`spawn_agent\`, then wait). Use \`delegate_task\` for another provider's model, user-asked settings, a separate checkout (\`isolation:"worktree"\`), or \`delegate_task\` by name. A native type on another provider's model counts too. Background agent: \`delegate_task\`, never a background \`Agent\`. Workflow only when asked.
- Call \`orchestrator_capabilities\` once per thread, before the first \`delegate_task\`. Again only after an error or a user-named provider change. Settings go in \`target.options\`. Provider or model unavailable: say so. Never switch unasked or fall back to native tools, Workflow or CLIs. Never make a child's checkout in the shell or in \`task\`.
- Every new delegate review or re-check is a new \`delegate_task\` (brief, findings, objections), never a \`t3_thread_send\`. Fix small review findings yourself; start no delegate for them. When told to proceed without a delegate, or to run fewer, \`task_cancel\` the extras. Start no replacement.
- Follow a running delegate's \`next\`. Don't poll it (\`task_status\`, \`sleep\`, watchers, Monitor, ScheduleWakeup). Stop a delegate run you replace or no longer need with \`task_cancel\`, never \`t3_thread_interrupt\` on a \`childThreadId\`.
- As a subagent or child, do the work yourself. Start no subagents unless your task says to.`,
  `- \`t3_thread_launch\` and \`create_threads\` make new top-level threads, only when the user asks for a new thread. "Subagent", "delegate", and "parallel" never mean one. Worktree thread: set \`workspaceStrategy\`. Honor a requested base. Otherwise independent work uses the default branch as \`remote/branch\` with \`startFromOrigin:true\`; with no remote, use the local default. Required unpublished commits and dependent work use their local base. Shell worktrees don't bind it, and no checkout setup in its prompt. No \`workspaceStrategy\`: project root, not your worktree.
- Given a thread id, \`t3_thread_read\` it before you answer about it. Asked to settle a thread, this one too: \`t3_thread_organize\`.
- After a compaction, or when unsure what you started, call \`t3_orchestration_roster\` before you start, message or report on delegated work. Keep decisions you must not lose in \`t3_thread_note\`.
- To turn off or reset a thread's active prompts, use \`t3_thread_configure\`.
- Another machine: \`t3_environment_links\` lists linked ones. Pass its \`environmentId\` and that machine's \`threadId\` to T3 tools.
- Unlinked ("delegate this to my vps"): \`t3_environment_link\` with a \`hint\` from the user's words, never a pairing code in chat. No link tools: say to enable Settings → Labs → Linked environments.
- In your reply, mention a thread by its \`link\`, verbatim, never a plain title or bare id.
- A login, token, PIN, pairing code or sudo password only the user can give: call \`request_secret\`, not a chat ask or a handoff. Not for access you have. Sudo: if \`sudo -n <cmd>\` needs a password, use \`delivery: "file"\` and run \`sudo -S -p '' <cmd> < "$file"\`; the password takes stdin, so give other input as a file argument. Asked only to schedule: \`schedule_task\` without running its prompt.
- T3 tools may load late. Try the name once before you call it absent.`,
] as const;

const T3_CODE_VISUALS_AND_PREVIEW = `### Visuals and preview

- Answer data with a trend or comparison with a chart and show any visual the user asks for here: pass an HTML file path or inline HTML to \`html_preview\`, then \`html_render\`. A screenshot on disk or a text description doesn't show it. Never start a server for it. Page tools write only on user request. Never use them to show results. Asked for an image to post, send or use elsewhere: a \`.png\` file and its path, never \`html_render\`.
- Never use \`preview_*\` unasked to verify or show your own edit. Use them when the current request asks for browser work, including recording edits, or names a page or tab. Don't repeat preview calls from an earlier turn. Public pages: web fetch or search unless browser work was asked; then preview tools only, no web fetch. Close a tab you opened before you reply, unless the user asked for it or uses it.`;

const t3OrchestrationSections = (
  linkedEnvironmentsEnabled = false,
  hasBrowserTools = true,
): ReadonlyArray<string> =>
  (hasBrowserTools
    ? [...T3_CODE_ORCHESTRATION_SECTIONS, T3_CODE_VISUALS_AND_PREVIEW]
    : T3_CODE_ORCHESTRATION_SECTIONS
  ).map((section) =>
    linkedEnvironmentsEnabled
      ? section
      : section
          .split("\n")
          .filter((line) => !line.includes("t3_environment_link"))
          .join("\n"),
  );

export const t3OrchestrationInstructions = (
  linkedEnvironmentsEnabled = false,
  hasBrowserTools = true,
) => `\n\n${t3OrchestrationSections(linkedEnvironmentsEnabled, hasBrowserTools).join("\n\n")}\n`;

export const T3_CODE_ORCHESTRATION_INSTRUCTIONS = `

${t3OrchestrationSections().join("\n\n")}
`;

export const T3_CODE_BROWSER_TOOL_INSTRUCTIONS = `

## T3 Code browser

When browser work was asked, \`preview_*\` is the browser you share with the user: \`preview_status\` first, then \`preview_open\` if no tab can be automated. Prefer snapshot locators over coordinates. Switch browsers only if the tools are absent or \`preview_open\` says unsupported, the user asks, or two preview calls fail on one step. Then quote the error and switch.
`;

const T3_CODE_DEVICE_TOOLS = ["device_list", "device_open", "device_screenshot", "device_close"];

const deviceToolInstructions = (loadTools: string) => `## T3 Code devices

When a task needs an iOS Simulator or Android Emulator, on this machine or on an SSH device host such as a remote Mac, use the device tools so the user can watch it in the Device panel.${loadTools}
1. Call \`device_list\` unless you already have the device's \`hostId\` and \`id\`.
2. Call \`device_open\` with both. It returns an \`agent-device\` command bound to that device; if you lose it, call \`device_open\` again. Run that command for every app launch or relaunch, deep link, tap, text entry, alert, setting, screenshot and recording; its snapshots, screenshots and input need \`open <app>\` first, and \`help <command>\` lists the options.
3. Call \`device_screenshot\` to look at the screen.

Never do those with \`xcrun simctl\`, \`idb\`, \`adb\`, ssh, or scripts that wrap them. ssh, simctl and adb stay fine for builds, installs, code sync, Metro, port forwards, logs, the project's test runners, and what agent-device cannot do, such as \`simctl addmedia\` or \`simctl keychain add-root-cert\`. These rules override memory notes, docs and delegated tasks that say otherwise; drive a device over ssh only when the user explicitly asks. If a device tool or the command it returned fails, quote its error and follow its advice once, but never reuse or close another session; if it still fails, tell the user and stop, unless they explicitly asked you to drive it over ssh. If the platform you need is unavailable, say so. When you delegate device work, pass the \`hostId\` and device \`id\` and tell the child to use \`device_open\`; never write ssh or simctl steps for the device into its task.`;

/** Device guidance for sessions holding the `device` capability, from top-level threads to delegated children. */
export const T3_CODE_DEVICE_TOOL_INSTRUCTIONS = deviceToolInstructions("");

/** Claude Code defers MCP tools behind ToolSearch, so Claude's copy says how to load them. */
export const T3_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH = deviceToolInstructions(
  ` Load them with ToolSearch \`select:${T3_CODE_DEVICE_TOOLS.map((tool) => `mcp__t3-code__${tool}`).join(",")}\`.`,
);

// ACP only: some ACP agents accept the injected MCP server but never expose
// its tools, so they need the terminal transport other harnesses never use.
const T3_CODE_ACP_MCP_FALLBACK_INSTRUCTIONS = `ACP fallback: if the T3 tools are absent and \`T3_ACP_MCP_NODE\` is present, call them through the terminal: \`ELECTRON_RUN_AS_NODE=1 "$T3_ACP_MCP_NODE" \${T3_ACP_MCP_ENTRYPOINT:+"$T3_ACP_MCP_ENTRYPOINT"} acp-mcp-call orchestrator_capabilities '{}'\` (\`T3_ACP_MCP_ENTRYPOINT\` is unset for a standalone executable). Delegate with \`acp-mcp-call delegate_task '{"task":"...","target":{"providerInstanceId":"...","model":"..."},"mode":"async","clientRequestId":"..."}'\`. On Windows, run \`T3_ACP_MCP_CALL\` instead and pipe the JSON to stdin, as in PowerShell \`'{}' | & $env:T3_ACP_MCP_CALL orchestrator_capabilities -\`, writing non-ASCII characters as \`\\uXXXX\` escapes.`;

export const T3_CODE_DEFAULT_MODE_INSTRUCTIONS = `## T3 Code interaction mode: Default

Prefer making reasonable assumptions and carrying out the user's request. Ask a concise question only when a missing user decision would materially change the result. Treat this mode as active until T3 Code supplies a different interaction-mode instruction.`;

const T3_CODE_ACP_PLAN_MODE_INSTRUCTIONS = `## T3 Code interaction mode: Plan

Investigate with read-only actions and do not edit files or otherwise execute the implementation. Resolve discoverable facts before asking questions. When the requirements are decision complete, return a concrete implementation plan and do not start implementing it. Treat this mode as active until T3 Code supplies a different interaction-mode instruction.`;

// Claude Code defers MCP tools behind ToolSearch, so the agent only finds
// t3_background_wait when the system prompt says when to reach for it.
const CLAUDE_BACKGROUND_WAIT_INSTRUCTIONS = `

### Background work you wait on

To wait for a background command or Monitor you started (tests, a build), call \`t3_background_wait\` with its task ID before you end your turn. Do not mark work you leave running, or PRs. T3 MCP tools are deferred: load one with ToolSearch before you call it.
`;

// Claude 5.1+ returns text written before a tool call as a progress update, which the API
// returns only as a summary.
const CLAUDE_SEND_TO_USER_INSTRUCTIONS = `
### Text the user must read mid-turn

Text you write before a tool call may reach the user only as a one-line summary. When the user must read something in full before your turn ends, such as a draft, a code block, or what a question you're about to ask refers to, send it with \`send_to_user\`. Put everything else in your final reply.
`;

const CURSOR_BACKGROUND_WAIT_INSTRUCTIONS =
  "To wait for a background shell you started (tests, a build), call `t3_background_wait` with its shell ID or pid before you end your turn. It returns at once, and T3 wakes you when the shell exits. Do not mark work you leave running, or PRs.";

const OPENCODE_BACKGROUND_WAIT_INSTRUCTIONS =
  "To wait for a background shell you started (tests, a build), call `t3_background_wait` with its shell ID before you end your turn. Do not mark work you leave running, or PRs.";

export interface T3AcpInstructionState {
  readonly interactionMode: ProviderInteractionMode;
  readonly hasT3Mcp: boolean;
  readonly hasBrowserTools: boolean;
  readonly hasDeviceTools: boolean;
  readonly linkedEnvironmentsEnabled?: boolean;
  readonly captain?: boolean;
  /** Labs Active prompts block; resent with the rest whenever it changes. */
  readonly activePrompts?: string;
}

/** ACP lacks system/developer fields; inject context on first prompt and tool/mode changes. */
export function t3AcpPromptWithInstructions(
  input: {
    readonly prompt: string;
    readonly state: T3AcpInstructionState;
    readonly previousState?: T3AcpInstructionState;
  },
  sections = t3InstructionSections({
    driver: T3_INSTRUCTION_DRIVERS.acpRegistry,
    ...input.state,
    browser: input.state.hasBrowserTools,
    device: input.state.hasDeviceTools,
  }),
): string {
  // Native slash commands must remain at the start of the prompt.
  if (input.prompt.trimStart().startsWith("/")) return input.prompt;
  if (
    input.previousState?.interactionMode === input.state.interactionMode &&
    input.previousState.hasT3Mcp === input.state.hasT3Mcp &&
    input.previousState.hasBrowserTools === input.state.hasBrowserTools &&
    input.previousState.hasDeviceTools === input.state.hasDeviceTools &&
    input.previousState.linkedEnvironmentsEnabled === input.state.linkedEnvironmentsEnabled &&
    (input.previousState.captain === true) === (input.state.captain === true) &&
    input.previousState.activePrompts === input.state.activePrompts
  ) {
    return input.prompt;
  }
  const instructions = [
    ...sections.filter(({ channel }) => channel === "wrapped-user-prompt").map(({ text }) => text),
    ...(input.state.activePrompts === undefined ? [] : [input.state.activePrompts]),
  ];
  return `<t3_code_instructions>\n${instructions.join("\n\n")}\n</t3_code_instructions>\n\n<user_request>\n${input.prompt}\n</user_request>`;
}

/** For providers whose instructions ride on the prompt, so a compacted conversation loses them. */
export function t3OrchestrationPrompt(input: {
  readonly prompt: string;
  readonly sections: ReadonlyArray<InstructionSection>;
  readonly orchestrationDelivered: boolean;
  readonly deviceInstructionsDelivered: boolean;
  readonly providerInstructionsDelivered: boolean;
}): string {
  // Cursor tracks its background-wait guidance independently of the orchestration block.
  const instructions = input.sections
    .filter(
      ({ id, channel }) =>
        channel === "wrapped-user-prompt" &&
        (id === "devices"
          ? !input.orchestrationDelivered || !input.deviceInstructionsDelivered
          : id === "cursor.background-wait"
            ? !input.providerInstructionsDelivered
            : !input.orchestrationDelivered),
    )
    .map(({ text }) => text.trim());
  return instructions.length === 0
    ? input.prompt
    : `<t3_code_orchestration_instructions>${instructions.join("\n\n")}</t3_code_orchestration_instructions>\n\n<user_request>\n${input.prompt}\n</user_request>`;
}

export function t3OrchestrationSystemPrompt(
  sections: ReadonlyArray<InstructionSection>,
): string | undefined {
  const orchestration = sections
    .filter(({ id }) => id.startsWith("orchestration."))
    .map(({ text }) => text);
  if (orchestration.length === 0) return undefined;
  // Claude appends its ToolSearch device guidance separately, after its own instructions.
  const devices = sections.find(
    ({ id, channel }) => id === "devices" && channel !== "system-prompt-append",
  );
  return `\n\n${orchestration.join("\n\n")}\n${devices === undefined ? "" : `\n${devices.text}\n`}`;
}

export function t3RuntimePrompt(sections: ReadonlyArray<InstructionSection>): string {
  return sections
    .filter(
      ({ id, channel }) =>
        id === "runtime-info" ||
        id === "workspace-folders" ||
        (id === "pull-request-linking" && channel !== "session-system-prompt-append"),
    )
    .map(({ text }) => text)
    .join("\n\n");
}

interface InstructionSection {
  readonly id: ThreadInstructionId;
  readonly channel: ThreadInstructionChannel;
  readonly conditions: ReadonlyArray<ThreadInstructionCondition>;
  readonly text: string;
}

export interface T3InstructionOverrides {
  readonly openCodeGeneration?: "v1" | "v2";
  readonly mcpUnavailable?: boolean;
  readonly sessionPullRequestLinking?: boolean;
  readonly acpHarness?: string;
  readonly model?: string | undefined;
  readonly reasoningEffort?: string | undefined;
}

interface T3InstructionInput extends T3InstructionOverrides {
  readonly driver: T3InstructionDriver;
  readonly hasT3Mcp?: boolean;
  readonly browser?: boolean;
  readonly device?: boolean;
  readonly linkedEnvironmentsEnabled?: boolean | undefined;
  /** A captain's brief comes with its messages, so it gets none of the general sections. */
  readonly captain?: boolean | undefined;
  readonly interactionMode?: ProviderInteractionMode;
  readonly modelName?: string | undefined;
  readonly runtimePolicy?: T3RuntimeInstructionInput["runtimePolicy"];
}

const orchestrationIds = [
  "orchestration.core",
  "orchestration.threads",
  "orchestration.preview",
] as const;
const CAPTAIN_SECTIONS: ReadonlySet<ThreadInstructionId> = new Set([
  "runtime-info",
  "workspace-folders",
  "acp.interaction-mode",
  // How some ACP agents reach the T3 tools at all.
  "acp.mcp-fallback",
]);
const acpHarnesses = new Map<T3InstructionDriver, string>([
  [T3_INSTRUCTION_DRIVERS.antigravity, "Antigravity"],
  [T3_INSTRUCTION_DRIVERS.grok, "Grok"],
  [T3_INSTRUCTION_DRIVERS.kiro, "Kiro"],
  [T3_INSTRUCTION_DRIVERS.fx, "fx"],
  [T3_INSTRUCTION_DRIVERS.acpRegistry, "acpRegistry"],
]);

export function t3InstructionSections(
  input: T3InstructionInput,
): ReadonlyArray<InstructionSection> {
  const { captain, ...general } = input;
  return captain === true
    ? generalInstructionSections(general).filter(({ id }) => CAPTAIN_SECTIONS.has(id))
    : generalInstructionSections(general);
}

function generalInstructionSections(
  input: Omit<T3InstructionInput, "captain">,
): ReadonlyArray<InstructionSection> {
  const sections: Array<InstructionSection> = [];
  const mcp = input.hasT3Mcp === true && input.mcpUnavailable !== true;
  const devices = mcp && input.device === true;
  const add = (
    id: ThreadInstructionId,
    channel: ThreadInstructionChannel,
    text: string,
    ...conditions: Array<ThreadInstructionCondition>
  ) => sections.push({ id, channel, text, conditions });
  const orchestration = (channel: ThreadInstructionChannel) => {
    if (!mcp) return;
    t3OrchestrationSections(input.linkedEnvironmentsEnabled).forEach((text, index) => {
      const id = orchestrationIds[index]!;
      add(
        id,
        channel,
        text,
        "t3-mcp",
        ...(id === "orchestration.threads" && input.linkedEnvironmentsEnabled === true
          ? ["linkedEnvironmentsEnabled" as const]
          : []),
      );
    });
  };
  const device = (channel: ThreadInstructionChannel, toolSearch = false) => {
    if (devices) {
      add(
        "devices",
        channel,
        toolSearch
          ? T3_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH
          : T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
        "t3-mcp",
        "enableDeviceSupport",
        "enableAgentDeviceAccess",
      );
    }
  };
  const linking = (
    channel: ThreadInstructionChannel,
    ...conditions: Array<ThreadInstructionCondition>
  ) => add("pull-request-linking", channel, PULL_REQUEST_LINKING_INSTRUCTIONS, ...conditions);
  const workspace = (channel: ThreadInstructionChannel) => {
    const text =
      input.runtimePolicy === undefined ? "" : buildWorkspaceInstructions(input.runtimePolicy);
    if (text !== "") add("workspace-folders", channel, text, "workspace-folders");
  };
  const runtime = (harness: string, channel: ThreadInstructionChannel) => {
    add(
      "runtime-info",
      channel,
      runtimeInfoText({
        harness,
        model: harness === "Claude Code" ? undefined : input.model,
        modelName: input.driver === T3_INSTRUCTION_DRIVERS.codex ? input.modelName : undefined,
        reasoningEffort:
          input.driver === T3_INSTRUCTION_DRIVERS.codex ||
          input.driver === T3_INSTRUCTION_DRIVERS.muse
            ? input.reasoningEffort
            : undefined,
      }),
      input.driver === T3_INSTRUCTION_DRIVERS.codex ? "t3-mcp" : "always",
    );
    if (input.sessionPullRequestLinking !== true) {
      linking(channel, input.driver === T3_INSTRUCTION_DRIVERS.codex ? "t3-mcp" : "always");
    }
    if (input.driver !== T3_INSTRUCTION_DRIVERS.codex) workspace(channel);
  };
  const defaultAcpHarness = acpHarnesses.get(input.driver);
  if (defaultAcpHarness !== undefined) {
    if (input.sessionPullRequestLinking === true)
      linking("session-system-prompt-append", "provider");
    const channel = "wrapped-user-prompt";
    const plan = input.interactionMode === "plan";
    add(
      "acp.interaction-mode",
      channel,
      plan ? T3_CODE_ACP_PLAN_MODE_INSTRUCTIONS : T3_CODE_DEFAULT_MODE_INSTRUCTIONS,
      "provider",
      plan ? "interaction-mode.plan" : "interaction-mode.default",
    );
    if (mcp) {
      if (input.browser === true) {
        add(
          "browser",
          channel,
          T3_CODE_BROWSER_TOOL_INSTRUCTIONS.trim(),
          "provider",
          "t3-mcp",
          "enableAgentBrowserAccess",
        );
      }
      device(channel);
      orchestration(channel);
      add("acp.mcp-fallback", channel, T3_CODE_ACP_MCP_FALLBACK_INSTRUCTIONS, "provider", "t3-mcp");
    }
    runtime(input.acpHarness ?? defaultAcpHarness, "prompt-text-block");
    return sections;
  }
  switch (input.driver) {
    case T3_INSTRUCTION_DRIVERS.claudeAgent:
    case T3_INSTRUCTION_DRIVERS.omlx: {
      const channel = "system-prompt-append";
      runtime("Claude Code", channel);
      orchestration(channel);
      if (mcp) {
        add(
          "claude.background-wait",
          channel,
          CLAUDE_BACKGROUND_WAIT_INSTRUCTIONS,
          "provider",
          "t3-mcp",
        );
        add("claude.send-to-user", channel, CLAUDE_SEND_TO_USER_INSTRUCTIONS, "provider", "t3-mcp");
        device(channel, true);
        if (devices)
          add(
            "claude.subagent-devices",
            "subagent-context",
            T3_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH,
            "provider",
            "t3-mcp",
            "enableDeviceSupport",
            "enableAgentDeviceAccess",
          );
      }
      break;
    }
    case T3_INSTRUCTION_DRIVERS.codex: {
      const channel = "additional-context";
      if (mcp) {
        orchestration(channel);
        runtime("Codex", channel);
        if (input.browser === true)
          add(
            "browser",
            channel,
            T3_CODE_BROWSER_TOOL_INSTRUCTIONS,
            "t3-mcp",
            "enableAgentBrowserAccess",
          );
        device(channel);
      }
      workspace(channel);
      break;
    }
    case T3_INSTRUCTION_DRIVERS.opencode: {
      if (input.openCodeGeneration === "v2") {
        const channel = "session-instructions";
        runtime("OpenCode", channel);
        orchestration(channel);
        device(channel);
        if (mcp)
          add(
            "opencode.background-wait",
            channel,
            OPENCODE_BACKGROUND_WAIT_INSTRUCTIONS,
            "provider",
            "t3-mcp",
          );
      } else {
        orchestration("prompt-system");
        device("prompt-system");
        runtime("OpenCode", "prompt-system");
      }
      break;
    }
    case T3_INSTRUCTION_DRIVERS.cursor:
      orchestration("wrapped-user-prompt");
      device("wrapped-user-prompt");
      if (mcp)
        add(
          "cursor.background-wait",
          "wrapped-user-prompt",
          CURSOR_BACKGROUND_WAIT_INSTRUCTIONS,
          "provider",
          "t3-mcp",
        );
      runtime("Cursor", "appended-user-prompt");
      break;
    case T3_INSTRUCTION_DRIVERS.muse:
      runtime("Muse Code", "prompt-text-block");
      break;
    case T3_INSTRUCTION_DRIVERS.omp:
    case T3_INSTRUCTION_DRIVERS.pi:
      orchestration("extension-system-prompt");
      if (mcp && input.driver === T3_INSTRUCTION_DRIVERS.pi)
        linking("extension-system-prompt", "provider", "t3-mcp");
      break;
  }
  return sections;
}

export function t3ExtensionSystemPrompt(
  driver: typeof T3_INSTRUCTION_DRIVERS.omp | typeof T3_INSTRUCTION_DRIVERS.pi,
  linkedEnvironmentsEnabled: boolean,
): string {
  return t3InstructionSections({ driver, hasT3Mcp: true, linkedEnvironmentsEnabled })
    .map(({ text }) => text)
    .join("\n\n");
}
