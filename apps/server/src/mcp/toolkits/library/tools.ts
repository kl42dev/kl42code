import { McpCapabilityUnavailableError, OrchestratorMcpFailure } from "@t3tools/contracts";
import * as LibraryRpc from "@t3tools/contracts/libraryRpc";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import { LibraryTransfer } from "../../../library/LibraryTransfer.ts";
import * as LibraryManagement from "../../../library/LibraryManagement.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: Schema.Union([
    LibraryRpc.LibraryOperationError,
    McpCapabilityUnavailableError,
    OrchestratorMcpFailure,
  ]),
  dependencies: [
    LibraryManagement.LibraryManagement,
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
};
const list = Tool.make("library_list", {
  ...shared,
  description:
    "List imported package and revision summaries on this environment. Imported does not mean selected or activated.",
  success: Schema.Array(LibraryRpc.LibraryPackageSummary),
}).annotate(Tool.Readonly, true);
const revision = Tool.make("library_read_revision", {
  ...shared,
  description:
    "Read portable component metadata for an exact imported revision on this environment. Returns no file contents or local bindings.",
  parameters: LibraryRpc.LibraryRevisionInput,
  success: LibraryRpc.LibraryRevisionView,
}).annotate(Tool.Readonly, true);
const selection = Tool.make("library_get_selection", {
  ...shared,
  description:
    "Read an existing project's selected exact revisions and dependency lock on this environment. Selection is intent; provider activation is not included.",
  parameters: LibraryRpc.LibraryProjectInput,
  success: LibraryRpc.LibraryProjectSelection,
}).annotate(Tool.Readonly, true);
const preview = Tool.make("library_preview_selection", {
  ...shared,
  description:
    "Preview replacing a project's Library selection on this environment. Use exact imported revisions and optional component IDs. Expands dependencies, reports conflicts and baseGeneration; writes nothing. Empty entries previews removal.",
  parameters: LibraryRpc.LibraryPreviewInput,
  success: LibraryRpc.LibrarySelectionPreview,
}).annotate(Tool.Readonly, true);
const commit = Tool.make("library_commit_selection", {
  ...shared,
  description:
    "Save the reviewed Library selection on this environment with expectedGeneration from its preview. Requires existing full-access settings permission. Rejects stale generations and conflicts. Empty entries clears; retained imported revisions allow reverting. Does not activate providers or read source directories.",
  parameters: LibraryRpc.LibraryCommitInput,
  success: LibraryRpc.LibraryProjectSelection,
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true);
const sync = Tool.make("library_sync_project", {
  ...shared,
  dependencies: [...shared.dependencies, LibraryTransfer],
  description:
    "Compare locked revisions in a project's registered checkout with a linked environment. Defaults to dryRun. Only on request, set dryRun false with full access to import missing whole revisions, including unselected files. Does not change the destination selection.",
  parameters: LibraryRpc.LibrarySyncProjectInput,
  success: LibraryRpc.LibrarySyncProjectResult,
}).annotate(Tool.Readonly, false);
export const LibraryToolkit = Toolkit.make(list, revision, selection, preview, commit, sync);
