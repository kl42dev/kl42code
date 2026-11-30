import {
  ProviderDriverKind,
  resolveContextPoint,
  type ContextPolicyAttachment,
  type ContextPolicySnapshot,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";

import { modelSelectionsEqual } from "./model.ts";

/** Adapter and client match these dialog strings; reword them only here. */
export const CLAUDE_RESUME_COMPACTION_NEVER_ANSWER = "Don't ask again";
export const CLAUDE_RESUME_COMPACTION_COMPACT_ANSWER = "Compact and continue";

export function formatClaudeResumeCompactionQuestion(input: {
  readonly ageMinutes: number;
  readonly estimatedTokens: number;
}): string {
  const ageLabel =
    input.ageMinutes >= 60
      ? `${Math.floor(input.ageMinutes / 60)}h ${input.ageMinutes % 60}m`
      : `${input.ageMinutes}m`;
  return `This session is ${ageLabel} old and uses ${input.estimatedTokens.toLocaleString("en-US")} tokens. Compact it before continuing?`;
}

const CLAUDE_RESUME_COMPACTION_QUESTION_PATTERN =
  /^This session is (\d+h \d+m|\d+m) old and uses \d{1,3}(?:,\d{3})* tokens\. Compact it before continuing\?$/u;

export function isClaudeResumeCompactionQuestion(question: string): boolean {
  return CLAUDE_RESUME_COMPACTION_QUESTION_PATTERN.test(question);
}

/**
 * The session age from an answered resume question whose answer was to compact, or null. Answers
 * are keyed by question id, and the id may itself be the question text.
 */
export function claudeResumeCompactionAge(questionAnswer: {
  readonly questionTextById?: Readonly<Record<string, string>> | undefined;
  readonly answers: Readonly<Record<string, unknown>>;
}): string | null {
  for (const [id, answer] of Object.entries(questionAnswer.answers)) {
    const age = CLAUDE_RESUME_COMPACTION_QUESTION_PATTERN.exec(
      questionAnswer.questionTextById?.[id] ?? id,
    )?.[1];
    const chosen = Array.isArray(answer) ? answer : [answer];
    if (age !== undefined && chosen.includes(CLAUDE_RESUME_COMPACTION_COMPACT_ANSWER)) return age;
  }
  return null;
}

/**
 * Context size below which T3 does not suggest or run a Claude compaction:
 * the stale-thread Compact chip and idle compaction. Matches Claude Code's
 * idleCompaction default of 200K.
 */
export const COMPACTION_SUGGESTION_MIN_TOKENS = 200_000;

const CLAUDE_DRIVER_KIND = ProviderDriverKind.make("claudeAgent");

function matchesClaudeContextPolicyAttachment(
  attachment: ContextPolicyAttachment,
  providerThread: Pick<
    OrchestrationV2ProviderThread,
    "id" | "providerSessionId" | "nativeThreadRef" | "status"
  >,
): boolean {
  return (
    attachment.providerThreadId === providerThread.id &&
    attachment.providerSessionId === providerThread.providerSessionId &&
    attachment.nativeThreadId === providerThread.nativeThreadRef?.nativeId &&
    providerThread.status !== "error" &&
    providerThread.status !== "closed" &&
    providerThread.status !== "archived"
  );
}

/**
 * Whether committed context policy suppresses Claude's legacy idle compaction paths.
 * Committed Off always suppresses for `claudeAgent` (excluding oMLX). A threshold
 * suppresses only when a caller proves a matching live applied binding (`liveGeneration`).
 */
export function suppressesClaudeLegacyIdleCompaction(input: {
  readonly driver: ProviderDriverKind;
  readonly desired: Pick<ContextPolicySnapshot, "policy" | "key" | "threadRevision" | "basis">;
  readonly providerThread?: Pick<
    OrchestrationV2ProviderThread,
    | "id"
    | "driver"
    | "providerInstanceId"
    | "providerSessionId"
    | "nativeThreadRef"
    | "status"
    | "contextPolicyBinding"
  >;
  readonly liveGeneration?: string;
}): boolean {
  if (input.driver !== CLAUDE_DRIVER_KIND) return false;
  const { policy, key, threadRevision, basis } = input.desired;
  if (policy?.mode === "off") return true;
  const thread = input.providerThread;
  const binding = thread?.contextPolicyBinding;
  return (
    policy?.mode === "threshold" &&
    thread?.driver === CLAUDE_DRIVER_KIND &&
    thread.providerInstanceId === basis.modelSelection.instanceId &&
    binding?.result.status === "applied" &&
    binding.result.target.mode === "threshold" &&
    binding.attachment.generation === input.liveGeneration &&
    matchesClaudeContextPolicyAttachment(binding.attachment, thread) &&
    Equal.equals(binding.key, key) &&
    binding.threadRevision === threadRevision &&
    modelSelectionsEqual(binding.basis.modelSelection, basis.modelSelection) &&
    basis.windowTokens !== undefined &&
    binding.basis.windowTokens === basis.windowTokens &&
    binding.result.target.atTokens === resolveContextPoint(policy.at, basis.windowTokens)
  );
}
