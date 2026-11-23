import * as Schema from "effect/Schema";
import { NonNegativeInt, ThreadId } from "./baseSchemas.ts";
import { ProviderDriverKind } from "./providerInstance.ts";

export const ThreadContextFilesListInput = Schema.Struct({ threadId: ThreadId });

export const THREAD_CONTEXT_FILE_SCOPES = ["system", "user", "ancestor", "cwd"] as const;
export type ThreadContextFileScope = (typeof THREAD_CONTEXT_FILE_SCOPES)[number];

export const THREAD_CONTEXT_FILE_SKIP_REASONS = [
  "too-large",
  "unreadable",
  "outside-allowed-roots",
] as const;
export type ThreadContextFileSkipReason = (typeof THREAD_CONTEXT_FILE_SKIP_REASONS)[number];

export const THREAD_CONTEXT_FILE_APPLICABILITIES = ["expected", "conditional"] as const;
export type ThreadContextFileApplicability = (typeof THREAD_CONTEXT_FILE_APPLICABILITIES)[number];

const ThreadContextFileEntry = Schema.Struct({
  path: Schema.String,
  /** Open string on the wire so older clients accept scopes added by newer servers. */
  scope: Schema.String,
  /** Open string on the wire. Conditional candidates depend on harness settings or runtime policy. */
  applicability: Schema.String,
  sizeBytes: Schema.NullOr(NonNegativeInt),
  truncated: Schema.Boolean,
  skipped: Schema.Boolean,
  /** Open string on the wire so older clients accept skip reasons added by newer servers. */
  skipReason: Schema.optionalKey(Schema.String),
  ruleUnknown: Schema.Boolean,
});
export type ThreadContextFileEntry = typeof ThreadContextFileEntry.Type;

/** Inventory inferred from current harness rules for this directory, independent of session history. */
export const ThreadContextFilesListResult = Schema.Struct({
  driver: ProviderDriverKind,
  cwd: Schema.String,
  /** True when the inventory is unavailable or may omit unverified rules or policies. */
  ruleUnknown: Schema.Boolean,
  /** Inventory was withheld because path confinement could not be verified. */
  unavailableReason: Schema.optionalKey(Schema.String),
  /** True when the scan reached a file, directory entry, or depth limit. */
  truncated: Schema.Boolean,
  /** True when user and system scopes were omitted from lookup for this session. */
  hostEntriesWithheld: Schema.Boolean,
  files: Schema.Array(ThreadContextFileEntry),
});
export type ThreadContextFilesListResult = typeof ThreadContextFilesListResult.Type;

export class ThreadContextFilesListError extends Schema.TaggedError<
  ThreadContextFilesListError,
  { readonly brand: unique symbol }
>()("ThreadContextFilesListError", {
  threadId: ThreadId,
  reason: Schema.Literals(["thread", "provider", "workspace"]),
}) {
  override get message(): string {
    return `Could not resolve ${this.reason} for thread context files.`;
  }
}
