import * as Effect from "effect/Effect";
import { checkoutVersion } from "./libraryCheckout.ts";
import { WS_METHODS } from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand } from "./runtime.ts";

export function createLibraryCommands<R, E>(runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>) {
  return {
    previewExport: createEnvironmentRpcCommand(runtime, {
      label: "library:previewExport",
      tag: WS_METHODS.libraryPreviewExport,
    }),
    exportRevision: createEnvironmentRpcCommand(runtime, {
      label: "library:exportRevision",
      tag: WS_METHODS.libraryExportRevision,
    }),
    importRevision: createEnvironmentRpcCommand(runtime, {
      label: "library:importRevision",
      tag: WS_METHODS.libraryImportRevision,
    }),
    previewTransfer: createEnvironmentRpcCommand(runtime, {
      label: "library:previewTransfer",
      tag: WS_METHODS.libraryPreviewTransfer,
    }),
    transfer: createEnvironmentRpcCommand(runtime, {
      label: "library:transfer",
      tag: WS_METHODS.libraryTransfer,
    }),
    list: createEnvironmentRpcCommand(runtime, {
      label: "library:list",
      tag: WS_METHODS.libraryList,
    }),
    readRevision: createEnvironmentRpcCommand(runtime, {
      label: "library:readRevision",
      tag: WS_METHODS.libraryReadRevision,
    }),
    inspect: createEnvironmentRpcCommand(runtime, {
      label: "library:inspect",
      tag: WS_METHODS.libraryInspect,
    }),
    import: createEnvironmentRpcCommand(runtime, {
      label: "library:import",
      tag: WS_METHODS.libraryImport,
    }),
    getSelection: createEnvironmentRpcCommand(runtime, {
      label: "library:getSelection",
      tag: WS_METHODS.libraryGetSelection,
    }),
    previewSelection: createEnvironmentRpcCommand(runtime, {
      label: "library:previewSelection",
      tag: WS_METHODS.libraryPreviewSelection,
    }),
    commitSelection: createEnvironmentRpcCommand(runtime, {
      label: "library:commitSelection",
      tag: WS_METHODS.libraryCommitSelection,
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => registry.update(checkoutVersion(environmentId), (n) => n + 1)),
    }),
    inspectCheckout: createEnvironmentRpcCommand(runtime, {
      label: "library:inspectCheckout",
      tag: WS_METHODS.libraryInspectCheckout,
    }),
    writeCheckoutLock: createEnvironmentRpcCommand(runtime, {
      label: "library:writeCheckoutLock",
      tag: WS_METHODS.libraryWriteCheckoutLock,
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => registry.update(checkoutVersion(environmentId), (n) => n + 1)),
    }),
    inspectSource: createEnvironmentRpcCommand(runtime, {
      label: "library:inspectSource",
      tag: WS_METHODS.libraryInspectSource,
    }),
    importSource: createEnvironmentRpcCommand(runtime, {
      label: "library:importSource",
      tag: WS_METHODS.libraryImportSource,
    }),
    authorMcpPackage: createEnvironmentRpcCommand(runtime, {
      label: "library:authorMcpPackage",
      tag: WS_METHODS.libraryAuthorMcpPackage,
    }),
  };
}
