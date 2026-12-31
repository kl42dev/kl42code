import type { EnvironmentId } from "@t3tools/contracts";
import * as LibraryRpc from "@t3tools/contracts/libraryRpc";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as LibraryManagement from "./LibraryManagement.ts";

const isLibraryOperationError = Schema.is(LibraryRpc.LibraryOperationError);
const decodeDestination = Schema.decodeEffect(
  Schema.fromJsonString(LibraryRpc.LibraryDestinationView),
);
const decodeImport = Schema.decodeEffect(Schema.fromJsonString(LibraryRpc.LibraryImportView));
const unavailable = () => new LibraryRpc.LibraryOperationError({ reason: "transfer-unavailable" });
type Input<S extends { readonly Type: unknown }> = S["Type"];

export class LibraryTransfer extends Context.Service<
  LibraryTransfer,
  {
    readonly syncProject: (
      input: Input<typeof LibraryRpc.LibrarySyncProjectInput>,
    ) => Effect.Effect<
      Input<typeof LibraryRpc.LibrarySyncProjectResult>,
      LibraryRpc.LibraryOperationError
    >;
    readonly preview: (
      input: Input<typeof LibraryRpc.LibraryTransferInput>,
    ) => Effect.Effect<LibraryRpc.LibraryTransferPreview, LibraryRpc.LibraryOperationError>;
    readonly send: (
      input: Input<typeof LibraryRpc.LibraryTransferConfirmInput>,
    ) => Effect.Effect<LibraryRpc.LibraryImportView, LibraryRpc.LibraryOperationError>;
  }
>()("t3/library/LibraryTransfer") {}

const make = Effect.gen(function* () {
  const links = yield* PeerLinks.PeerLinks;
  const library = yield* LibraryManagement.LibraryManagement;
  const http = yield* HttpClient.HttpClient;

  const destination = Effect.fn("LibraryTransfer.destination")(function* (
    environmentId: EnvironmentId,
    readOnly = false,
  ) {
    if (!(yield* links.enabled)) return yield* unavailable();
    const resolved = yield* links.resolve(environmentId).pipe(Effect.mapError(unavailable));
    if (
      resolved.link.environmentId !== environmentId ||
      DateTime.isLessThanOrEqualTo(resolved.link.expiresAt, yield* DateTime.now)
    )
      return yield* unavailable();
    if (!readOnly && resolved.link.access !== "full-access")
      return yield* new LibraryRpc.LibraryOperationError({ reason: "transfer-denied" });
    return resolved;
  });

  const call = Effect.fn("LibraryTransfer.call")(
    function* <A>(
      target: PeerLinks.ResolvedPeerLink,
      operation: "inspect" | "import",
      body: unknown,
      decode: (json: string) => Effect.Effect<A, Schema.SchemaError>,
    ) {
      const response = yield* HttpClientRequest.post(
        `${target.url}/api/library/portable/${operation}`,
      ).pipe(
        HttpClientRequest.bearerToken(target.token),
        HttpClientRequest.bodyJson(body),
        Effect.flatMap(http.execute),
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        Effect.mapError(unavailable),
      );
      if (response.status === 401 || response.status === 403)
        return yield* new LibraryRpc.LibraryOperationError({ reason: "transfer-denied" });
      if (response.status === 404)
        return yield* new LibraryRpc.LibraryOperationError({ reason: "transfer-unsupported" });
      if (response.status !== 200) return yield* unavailable();
      const chunks: Array<Uint8Array> = [];
      let length = 0;
      yield* response.stream.pipe(
        Stream.runForEach((chunk) => {
          length += chunk.byteLength;
          if (length > 12 * 1024 * 1024) return Effect.fail(unavailable());
          chunks.push(chunk);
          return Effect.void;
        }),
        Effect.mapError(unavailable),
      );
      const bytes = new Uint8Array(length);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return yield* Effect.try({
        try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
        catch: unavailable,
      }).pipe(Effect.flatMap(decode), Effect.mapError(unavailable));
    },
    Effect.timeout(Duration.seconds(30)),
    Effect.mapError((error) => (isLibraryOperationError(error) ? error : unavailable())),
  );
  const inspect = Effect.fn("LibraryTransfer.preview")(function* (
    input: Input<typeof LibraryRpc.LibraryTransferInput>,
    readOnly = false,
  ) {
    const source = yield* library.previewExport(input);
    const target = yield* destination(input.destinationEnvironmentId, readOnly);
    const result = yield* call(
      target,
      "inspect",
      {
        packageId: input.packageId,
        revisionId: input.revisionId,
        destinationEnvironmentId: input.destinationEnvironmentId,
      },
      decodeDestination,
    );
    if (
      result.destinationEnvironmentId !== input.destinationEnvironmentId ||
      result.packageId !== input.packageId ||
      result.revisionId !== input.revisionId
    )
      return yield* unavailable();
    return { source, destination: result };
  });
  const preview: LibraryTransfer["Service"]["preview"] = (input) => inspect(input);
  const send: LibraryTransfer["Service"]["send"] = Effect.fn("LibraryTransfer.send")(
    function* (input) {
      yield* preview(input);
      const revision = yield* library.exportRevision(input);
      // Resolve again immediately before sending; no token or route is cached by this service.
      const target = yield* destination(input.destinationEnvironmentId);
      const result = yield* call(target, "import", { ...input, revision }, decodeImport);
      if (
        result.summary.packageId !== input.packageId ||
        result.summary.revisionId !== input.revisionId
      )
        return yield* unavailable();
      return result;
    },
  );
  const syncProject: LibraryTransfer["Service"]["syncProject"] = Effect.fn(
    "LibraryTransfer.syncProject",
  )(function* ({ projectId, destinationEnvironmentId, dryRun = true }) {
    yield* destination(destinationEnvironmentId, dryRun);
    const locked = yield* library.resolveProjectLock({ projectId });
    const revisions = new Map<string, Input<typeof LibraryRpc.LibraryRevisionInput>>();
    for (const { packageId, revisionId } of locked)
      revisions.set(revisionId, { packageId, revisionId });
    const matchesLock = (
      ref: Input<typeof LibraryRpc.LibraryRevisionInput>,
      view: LibraryRpc.LibraryRevisionView,
    ) =>
      view.summary.packageId === ref.packageId &&
      view.summary.revisionId === ref.revisionId &&
      locked.every(
        (entry) =>
          entry.revisionId !== ref.revisionId ||
          view.components.find((component) => component.id === entry.componentId)?.digest ===
            entry.digest,
      );
    const missing: Array<Input<typeof LibraryRpc.LibraryRevisionInput>> = [];
    for (const ref of revisions.values()) {
      const { source, destination: peer } = yield* inspect(
        { ...ref, destinationEnvironmentId },
        dryRun,
      );
      if (
        peer.alreadyImported !== peer.revisions.includes(ref.revisionId) ||
        (peer.alreadyImported && !peer.verified)
      )
        return yield* unavailable();
      if (!matchesLock(ref, source)) return yield* unavailable();
      if (!peer.alreadyImported) missing.push(ref);
    }
    if (!dryRun)
      for (const ref of missing) {
        const result = yield* send({ ...ref, destinationEnvironmentId, confirmed: true });
        if (!matchesLock(ref, result)) return yield* unavailable();
      }
    return { dryRun, missing, transferred: dryRun ? [] : missing };
  });
  return LibraryTransfer.of({ preview, send, syncProject });
});
export const layer = Layer.effect(LibraryTransfer, make);
