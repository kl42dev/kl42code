import * as Schema from "effect/Schema";
import { NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import {
  LibraryComponentId,
  LibraryComponentKind,
  LibraryGithubSource,
  LibraryRevisionId,
} from "./library.ts";
import { LibraryInspectionView } from "./libraryRpc.ts";

// Remote sources get their own RPCs so `library.inspect`/`library.import` keep their directory
// payloads. `source` is discriminated by `kind`; GitHub is the only remote kind so far.

/** A canonical `https://github.com/<owner>/<repo>/tree/<ref>[/<path>]` URL, resolved by the server. */
export const LibraryGithubSourceRequest = Schema.Struct({
  kind: Schema.Literal("github"),
  url: TrimmedNonEmptyString.check(Schema.isMaxLength(2048)),
  layout: LibraryGithubSource.fields.layout,
});
export type LibraryGithubSourceRequest = typeof LibraryGithubSourceRequest.Type;

export const LibrarySourceInspectInput = Schema.Struct({
  source: Schema.Union([LibraryGithubSourceRequest]),
});
export type LibrarySourceInspectInput = typeof LibrarySourceInspectInput.Type;

/** Commits exactly the inspected commit and revision; anything else fails as `source-changed`. */
export const LibrarySourceImportInput = Schema.Struct({
  source: Schema.Union([LibraryGithubSource]),
  expectedRevisionId: LibraryRevisionId,
  confirmed: Schema.Literal(true),
});
export type LibrarySourceImportInput = typeof LibrarySourceImportInput.Type;

export const LibrarySourceNoticeCode = Schema.Literals([
  /** No `t3-package.json`: T3 generated one from the layout. It is part of the revision. */
  "generated-manifest",
  /** A single skill or bare skills directory was placed under `skills/` without changing bytes. */
  "rerooted",
  /** The author's Claude Code distribution: intended for Claude Code, not Codex or OMP. */
  "claude-distribution",
  "agents-unsupported",
  "hooks-unsupported",
  "automations-unsupported",
  /** Commands, rules, MCP and other native configuration files kept as bytes, not components. */
  "native-config-unsupported",
  /** SKILL.md files outside `skills/<name>/` are kept as bytes, not components. */
  "nested-skills",
  /** Skill directories whose names are not portable component IDs. */
  "skills-skipped",
  /** Files with an executable mode or script extension. Never run during import. */
  "executable-content",
  /** Submodules are pointers to other repositories and are not downloaded. */
  "gitlinks-skipped",
]);
export type LibrarySourceNoticeCode = typeof LibrarySourceNoticeCode.Type;

export const LIBRARY_SOURCE_NOTICE_MAX_PATHS = 64;

export const LibrarySourceNotice = Schema.Struct({
  code: LibrarySourceNoticeCode,
  /** Up to {@link LIBRARY_SOURCE_NOTICE_MAX_PATHS} affected paths; `count` is the full number. */
  paths: Schema.Array(Schema.String).check(Schema.isMaxLength(LIBRARY_SOURCE_NOTICE_MAX_PATHS)),
  count: NonNegativeInt,
});
export type LibrarySourceNotice = typeof LibrarySourceNotice.Type;

/** What the projection planner would do with each component if the whole package were selected. */
export const LibrarySourceCompatibility = Schema.Struct({
  harness: Schema.Literals(["codex", "claudeAgent", "omp"]),
  /** Null when planning succeeded; otherwise why no projection could be planned at all. */
  failure: Schema.NullOr(Schema.String),
  components: Schema.Array(
    Schema.Struct({
      componentId: LibraryComponentId,
      kind: LibraryComponentKind,
      status: Schema.Literals(["projected", "included", "not-needed", "unsupported"]),
      problem: Schema.NullOr(Schema.String),
      warnings: Schema.Array(Schema.String),
    }),
  ),
});
export type LibrarySourceCompatibility = typeof LibrarySourceCompatibility.Type;

export const LibrarySourceInspectionView = Schema.Struct({
  ...LibraryInspectionView.fields,
  source: LibraryGithubSource,
  manifest: Schema.Literals(["declared", "generated"]),
  notices: Schema.Array(LibrarySourceNotice),
  compatibility: Schema.Array(LibrarySourceCompatibility),
});
export type LibrarySourceInspectionView = typeof LibrarySourceInspectionView.Type;
