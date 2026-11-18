import * as Effect from "effect/Effect";
import * as LibraryManagement from "../../../library/LibraryManagement.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { LibraryToolkit } from "./tools.ts";

const service = McpInvocationContext.requireMcpCapability("orchestration").pipe(
  Effect.andThen(LibraryManagement.LibraryManagement),
);
export const layer = McpToolAccess.toLayer(LibraryToolkit, {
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
