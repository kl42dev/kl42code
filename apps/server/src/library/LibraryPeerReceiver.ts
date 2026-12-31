import {
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  type EnvironmentId,
} from "@t3tools/contracts";
import * as LibraryRpc from "@t3tools/contracts/libraryRpc";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as LibraryManagement from "./LibraryManagement.ts";

type Input<S extends { readonly Type: unknown }> = S["Type"];
export class LibraryPeerReceiver extends Context.Service<
  LibraryPeerReceiver,
  {
    readonly authorize: (
      request: HttpServerRequest.HttpServerRequest,
      operation: "inspect" | "import",
    ) => Effect.Effect<void, LibraryRpc.LibraryOperationError>;
    readonly inspect: (
      input: Input<typeof LibraryRpc.LibraryTransferInput>,
    ) => Effect.Effect<LibraryRpc.LibraryDestinationView, LibraryRpc.LibraryOperationError>;
    readonly import: (
      input: Input<typeof LibraryRpc.LibraryPortableImportInput> & {
        readonly destinationEnvironmentId: EnvironmentId;
      },
    ) => Effect.Effect<LibraryRpc.LibraryImportView, LibraryRpc.LibraryOperationError>;
  }
>()("t3/library/LibraryPeerReceiver") {}

const make = Effect.gen(function* () {
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const settings = yield* ServerSettings.ServerSettingsService;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const library = yield* LibraryManagement.LibraryManagement;
  const assertIdentity = Effect.fn("LibraryPeerReceiver.assertIdentity")(function* (
    destinationEnvironmentId: EnvironmentId,
  ) {
    if ((yield* environment.getEnvironmentId) !== destinationEnvironmentId)
      return yield* new LibraryRpc.LibraryOperationError({ reason: "transfer-unavailable" });
  });
  return LibraryPeerReceiver.of({
    authorize: Effect.fn("LibraryPeerReceiver.authorize")(function* (request, operation) {
      const session = yield* auth
        .authenticateMcpClient(request)
        .pipe(
          Effect.mapError(
            () => new LibraryRpc.LibraryOperationError({ reason: "transfer-denied" }),
          ),
        );
      const enabled = yield* settings.getSettings.pipe(
        Effect.map((value) => value.linkedEnvironmentsEnabled),
        Effect.mapError(
          () => new LibraryRpc.LibraryOperationError({ reason: "transfer-unavailable" }),
        ),
      );
      if (
        !session.peerLink ||
        !(
          (operation === "inspect" && session.scopes?.includes(AuthOrchestrationReadScope)) ||
          (session.scopes?.includes(AuthSettingsWriteScope) && session.access === "full-access")
        ) ||
        !enabled
      )
        return yield* new LibraryRpc.LibraryOperationError({ reason: "transfer-denied" });
    }),
    inspect: Effect.fn("LibraryPeerReceiver.inspect")(function* (input) {
      yield* assertIdentity(input.destinationEnvironmentId);
      const packages = yield* library.list();
      const revisions =
        packages
          .find((pkg) => pkg.packageId === input.packageId)
          ?.revisions.map((revision) => revision.revisionId) ?? [];
      const alreadyImported = revisions.includes(input.revisionId);
      // An explicit re-import can repair damaged blobs. Sync must never count them as present.
      const verified =
        alreadyImported && (yield* library.previewExport(input).pipe(Effect.isSuccess));
      return { ...input, alreadyImported, verified, revisions };
    }),
    import: Effect.fn("LibraryPeerReceiver.import")(function* (input) {
      yield* assertIdentity(input.destinationEnvironmentId);
      return yield* library.importRevision(input);
    }),
  });
});
export const layer = Layer.effect(LibraryPeerReceiver, make);
