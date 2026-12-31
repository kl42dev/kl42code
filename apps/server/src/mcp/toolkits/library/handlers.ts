import * as Effect from "effect/Effect";
import { LibraryTransfer } from "../../../library/LibraryTransfer.ts";
import type * as LibraryRpc from "@t3tools/contracts/libraryRpc";
import * as LibraryManagement from "../../../library/LibraryManagement.ts";
import { assertNotLinked } from "../../linkOrigin.ts";
import { readCaller } from "../../threadAccess.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { LibraryToolkit } from "./tools.ts";

const service = McpInvocationContext.requireMcpCapability("orchestration").pipe(
  Effect.andThen(LibraryManagement.LibraryManagement),
);
const sync = (input: typeof LibraryRpc.LibrarySyncProjectInput.Type) =>
  McpInvocationContext.requireMcpCapability("orchestration").pipe(
    Effect.andThen(LibraryTransfer),
    Effect.flatMap((transfer) => transfer.syncProject(input)),
  );
export const layer = McpToolAccess.toLayer(LibraryToolkit, {
  library_sync_project: McpToolAccess.either(
    (input) => input.dryRun !== false,
    McpToolAccess.reads((input) =>
      readCaller().pipe(
        Effect.flatMap((caller) => assertNotLinked(caller, "use this environment's links")),
        Effect.andThen(sync(input)),
      ),
    ),
    McpToolAccess.writesEnvironment(sync),
  ),
  library_list: McpToolAccess.reads(() =>
    service.pipe(Effect.flatMap((library) => library.list())),
  ),
  library_read_revision: McpToolAccess.reads((input) =>
    service.pipe(Effect.flatMap((library) => library.readRevision(input))),
  ),
  library_get_selection: McpToolAccess.reads((input) =>
    service.pipe(Effect.flatMap((library) => library.getSelection(input))),
  ),
  library_preview_selection: McpToolAccess.reads((input) =>
    service.pipe(Effect.flatMap((library) => library.previewSelection(input))),
  ),
  library_commit_selection: McpToolAccess.writesEnvironment((input) =>
    service.pipe(Effect.flatMap((library) => library.commitSelection(input))),
  ),
});
