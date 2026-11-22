import {
  type EnvironmentId,
  type ThreadId,
  type ThreadInstructionSection,
  ThreadInstructionsReadError,
  type ThreadInstructionsReadResult,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";
import type { AtomCommand } from "./state/runtime.ts";

const sectionNames: Readonly<Record<string, string>> = {
  "orchestration.core": msg("Delegation and workflows"),
  "orchestration.threads": msg("Threads and environments"),
  "orchestration.preview": msg("Visuals and preview"),
  "runtime-info": msg("Agent runtime"),
  "pull-request-linking": msg("Pull request linking"),
  "workspace-folders": msg("Workspace folders"),
  browser: msg("Browser tools"),
  devices: msg("Device tools"),
  "claude.background-wait": msg("Waiting for background work"),
  "claude.send-to-user": msg("Sending updates to the user"),
  "claude.subagent-devices": msg("Device tools for subagents"),
  "cursor.background-wait": msg("Waiting for background work"),
  "opencode.background-wait": msg("Waiting for background work"),
  "acp.interaction-mode": msg("Interaction mode"),
  "acp.mcp-fallback": msg("Tool connection fallback"),
};

const channelNames: Readonly<Record<string, string>> = {
  "system-prompt-append": msg("System prompt addition"),
  "session-system-prompt-append": msg("Session system prompt addition"),
  "subagent-context": msg("Subagent context"),
  "additional-context": msg("Additional context"),
  "prompt-system": msg("System instructions with the prompt"),
  "session-instructions": msg("Session instructions"),
  "wrapped-user-prompt": msg("Around the user prompt"),
  "appended-user-prompt": msg("After the user prompt"),
  "prompt-text-block": msg("Separate prompt text block"),
  "extension-system-prompt": msg("Extension system prompt"),
};

const reasonLabels: Readonly<Record<string, string>> = {
  always: msg("Always included"),
  provider: msg("Used by this provider"),
  "t3-mcp": msg("T3 tools are available"),
  enableAgentBrowserAccess: msg("Agent browser access is on"),
  enableDeviceSupport: msg("Device hub is on"),
  enableAgentDeviceAccess: msg("Agent device access is on"),
  linkedEnvironmentsEnabled: msg("Linked environments adds guidance"),
  "interaction-mode.default": msg("Build mode is selected"),
  "interaction-mode.plan": msg("Plan mode is selected"),
  "workspace-folders": msg("Workspace folders are configured"),
};

function resolveLabel(
  labels: Readonly<Record<string, string>>,
  value: string,
  resolve: MFunctionType,
) {
  return Object.hasOwn(labels, value) ? resolve(labels[value]!) : value;
}

export function formatThreadInstructionSize(
  utf8Bytes: number,
  locale: string,
  resolve: MFunctionType,
): string {
  const formatter = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
  return utf8Bytes < 1000
    ? resolve(msg("{size} B", { size: formatter.format(utf8Bytes) }))
    : resolve(msg("{size} KB", { size: formatter.format(utf8Bytes / 1000) }));
}

export function summarizeThreadInstructions(
  sections: ReadonlyArray<{ readonly utf8Bytes: number }>,
) {
  return {
    count: sections.length,
    utf8Bytes: sections.reduce((total, section) => total + section.utf8Bytes, 0),
  };
}

export function keyedThreadInstructions<
  T extends { readonly id: string; readonly channel: string },
>(sections: ReadonlyArray<T>): ReadonlyArray<{ readonly key: string; readonly section: T }> {
  const seen = new Map<string, number>();
  return sections.map((section) => {
    const base = `${section.id}\0${section.channel}`;
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    return { key: count === 1 ? base : `${base}\0${count}`, section };
  });
}

export function describeThreadInstruction(
  section: {
    readonly id: string;
    readonly channel: string;
    readonly conditions: ReadonlyArray<string>;
    readonly utf8Bytes: number;
  },
  resolve: MFunctionType = mFallback,
  locale = "en",
) {
  const primary =
    section.conditions.find((condition) => condition !== "provider" && condition !== "t3-mcp") ??
    section.conditions.find((condition) => condition === "t3-mcp") ??
    section.conditions[0];

  return {
    name: resolveLabel(sectionNames, section.id, resolve),
    channel: resolveLabel(channelNames, section.channel, resolve),
    reasons: section.conditions.map((condition) => resolveLabel(reasonLabels, condition, resolve)),
    primaryReason: primary === undefined ? null : resolveLabel(reasonLabels, primary, resolve),
    size: formatThreadInstructionSize(section.utf8Bytes, locale, resolve),
  };
}

type ThreadInstructionsErrorReason = ThreadInstructionsReadError["reason"];

const sourceLabels: Readonly<Record<string, string>> = {
  "live-mcp-session": msg("Based on the running session."),
  "resolved-settings": msg("Based on settings for the next session."),
};

const errorLabels: Readonly<Record<ThreadInstructionsErrorReason, string>> = {
  thread: msg("This thread is not available."),
  provider: msg("This thread's provider is not available."),
  workspace: msg("This thread's workspace is not available."),
};

const genericErrorLabel = msg("Could not read T3 instructions.");

const isThreadInstructionsReadError = Schema.is(ThreadInstructionsReadError);

function readErrorReason(cause: Cause.Cause<unknown>): ThreadInstructionsErrorReason | null {
  const error = Option.getOrNull(Cause.findErrorOption(cause));
  return isThreadInstructionsReadError(error) ? error.reason : null;
}

export function describeThreadInstructionsSource(
  source: string,
  resolve: MFunctionType = mFallback,
): string | null {
  return Object.hasOwn(sourceLabels, source) ? resolve(sourceLabels[source]!) : null;
}

export function describeThreadInstructionsError(
  reason: ThreadInstructionsErrorReason | null,
  resolve: MFunctionType = mFallback,
): string {
  return reason !== null && Object.hasOwn(errorLabels, reason)
    ? resolve(errorLabels[reason])
    : resolve(genericErrorLabel);
}

export type ThreadInstructionsState =
  | { readonly kind: "hidden" }
  | { readonly kind: "loading" }
  | { readonly kind: "error"; readonly reason: ThreadInstructionsErrorReason | null }
  | {
      readonly kind: "ready";
      readonly source: ThreadInstructionsReadResult["source"];
      readonly sections: ReadonlyArray<ThreadInstructionSection>;
      readonly refreshing: boolean;
    };

const HIDDEN: ThreadInstructionsState = { kind: "hidden" };
const hiddenInstructions = Atom.make<ThreadInstructionsState>(HIDDEN);

export function createThreadInstructionsAtomFamily<E>(
  command: AtomCommand<
    { readonly environmentId: EnvironmentId; readonly input: { readonly threadId: ThreadId } },
    ThreadInstructionsReadResult,
    E
  > & { readonly permissionAtom: (environmentId: EnvironmentId) => Atom.Atom<boolean> },
) {
  const family = Atom.family((key: string) => {
    const [environmentId, threadId] = JSON.parse(key) as [EnvironmentId, ThreadId];
    const permission = command.permissionAtom(environmentId);
    const read = Atom.make((get) =>
      command.run(get.registry, { environmentId, input: { threadId } }),
    );
    return Atom.readable(
      (get): ThreadInstructionsState => {
        if (!get(permission)) return HIDDEN;
        const result = get(read);
        if (result._tag === "Initial" || (result._tag === "Failure" && result.waiting)) {
          return { kind: "loading" };
        }
        if (result._tag === "Failure") {
          return { kind: "error", reason: readErrorReason(result.cause) };
        }
        return {
          kind: "ready",
          source: result.value.source,
          sections: result.value.sections,
          refreshing: result.waiting,
        };
      },
      (refresh) => {
        refresh(read);
      },
    ).pipe(Atom.withLabel("thread-instructions:read"));
  });

  return (target: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId | undefined;
    readonly active: boolean;
    readonly capability: boolean;
  }): Atom.Atom<ThreadInstructionsState> =>
    target.active && target.capability && target.threadId !== undefined
      ? family(JSON.stringify([target.environmentId, target.threadId]))
      : hiddenInstructions;
}
