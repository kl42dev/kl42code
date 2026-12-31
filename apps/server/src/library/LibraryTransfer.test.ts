import * as LibraryPeerReceiver from "./LibraryPeerReceiver.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ProjectId,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  EnvironmentId,
  type PeerLink,
  PeerLinkError,
} from "@t3tools/contracts";
import type { LibraryComponentId, LibraryPackageId } from "@t3tools/contracts/library";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import { HttpClient, HttpClientResponse, HttpRouter } from "effect/http";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PackageLibrary from "./PackageLibrary.ts";
import * as LibraryManagement from "./LibraryManagement.ts";
import * as LibraryCheckoutSelection from "./LibraryCheckoutSelection.ts";
import * as LibraryTransfer from "./LibraryTransfer.ts";
import * as LibraryHttp from "./http.ts";

const endpoint = () =>
  LibraryManagement.layer.pipe(
    Layer.provide(LibraryCheckoutSelection.layer),
    Layer.provideMerge(PackageLibrary.layer),
    Layer.provide(
      Layer.succeed(ProjectService.ProjectService, {
        getById: () => Effect.succeedSome({ workspaceRoot: process.cwd() }),
      } as unknown as ProjectService.ProjectService["Service"]),
    ),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "library-endpoint-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.fresh,
  );

it.effect(
  "previews and explicitly sends to an isolated authenticated endpoint, retaining local-only use on normal route failures",
  () =>
    Effect.gen(function* () {
      const a = yield* endpoint().pipe(Layer.build);
      const b = yield* endpoint().pipe(Layer.build);
      const source = Context.get(a, PackageLibrary.PackageLibrary);
      const destination = Context.get(b, PackageLibrary.PackageLibrary);
      const fs = Context.get(a, FileSystem.FileSystem);
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      yield* fs.writeFileString(
        `${root}/t3-package.json`,
        JSON.stringify({
          schemaVersion: 1,
          packageId: "inert",
          components: [{ id: "support", kind: "support", path: "inert.txt" }],
        }),
      );
      yield* fs.writeFileString(`${root}/inert.txt`, "Never executed.");
      const imported = yield* source.importDirectory({ sourcePath: root });
      const input = {
        packageId: imported.revision.packageId,
        revisionId: imported.revision.revisionId,
        destinationEnvironmentId: EnvironmentId.make("fixture-b"),
      };
      let imports = 0;
      let omitVerification = false;
      let authenticated = true;
      let writable = true;
      let reachable = true;
      let supported = true;
      let expired = false;
      let destinationIdentity = input.destinationEnvironmentId;
      let peerSession = true;
      let linkedAccess: PeerLink["access"] = "full-access";
      const auth = Layer.mock(EnvironmentAuth.EnvironmentAuth)({
        authenticateMcpClient: () =>
          authenticated
            ? Effect.succeed({
                sessionId: "fixture",
                peerLink: peerSession,
                access: linkedAccess,
                scopes: writable ? [AuthSettingsWriteScope] : [AuthOrchestrationReadScope],
                mayShareDevices: false,
                label: "Fixture",
              } as unknown as EnvironmentAuth.McpClientSession)
            : Effect.fail(new EnvironmentAuth.ServerAuthMissingCredentialError({})),
      });
      const requestContext = yield* Layer.mergeAll(
        auth,
        Layer.succeedContext(b),
        ServerSettings.layerTest({ linkedEnvironmentsEnabled: true }),
        Layer.succeed(ServerEnvironment.ServerEnvironment, {
          getEnvironmentId: Effect.sync(() => destinationIdentity),
          getDescriptor: Effect.die("unused"),
        }),
      ).pipe(Layer.build);
      const routes = LibraryHttp.layer.pipe(
        Layer.provide(
          LibraryPeerReceiver.layer.pipe(Layer.provide(Layer.succeedContext(requestContext))),
        ),
      );
      const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
      yield* Effect.addFinalizer(() => Effect.promise(dispose));
      const client = HttpClient.make((request) =>
        Effect.gen(function* () {
          expect(request.headers.authorization).toBe("Bearer inert-fixture");
          if (!reachable) return yield* Effect.die("No real network is allowed.");
          if (!supported || (request.url.endsWith("/import") && ++imports === 2))
            return HttpClientResponse.fromWeb(request, new Response(null, { status: 404 }));
          expect(request.body._tag).toBe("Uint8Array");
          const body =
            request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
          const result = yield* Effect.promise(() =>
            handler(
              new Request(request.url, { method: request.method, headers: request.headers, body }),
            ),
          );
          if (omitVerification && request.url.endsWith("/inspect")) {
            return HttpClientResponse.fromWeb(
              request,
              Response.json({ ...input, alreadyImported: true, revisions: [input.revisionId] }),
            );
          }
          return HttpClientResponse.fromWeb(request, result);
        }),
      );
      const links = Layer.mock(PeerLinks.PeerLinks)({
        enabled: Effect.succeed(true),
        resolve: () =>
          !reachable
            ? Effect.fail(new PeerLinkError({ reason: "unreachable", message: "Fixture offline" }))
            : Effect.succeed({
                url: "http://fixture.invalid",
                token: "inert-fixture",
                capabilities: { repositoryIdentity: false },
                link: {
                  environmentId: input.destinationEnvironmentId,
                  access: linkedAccess,
                  expiresAt: DateTime.makeUnsafe(expired ? "1960-01-01" : "2099-01-01"),
                } as PeerLink,
              }),
      });
      const transfer = yield* LibraryTransfer.LibraryTransfer.pipe(
        Effect.provide(
          LibraryTransfer.layer.pipe(
            Layer.provide(Layer.succeedContext(a)),
            Layer.provide(links),
            Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
          ),
        ),
      );
      expect((yield* transfer.preview(input)).destination.alreadyImported).toBe(false);
      expect(yield* destination.listPackages()).toEqual([]);
      const projectId = ProjectId.make("sync");
      yield* fs.writeFileString(
        root + "/t3-package.json",
        (yield* fs.readFileString(root + "/t3-package.json")).replace('"inert"', '"second"'),
      );
      const second = (yield* source.importDirectory({ sourcePath: root })).revision;
      yield* source.applyProjectSelection({
        projectId,
        expectedGeneration: 0,
        entries: [
          { packageId: input.packageId, revisionId: input.revisionId },
          { packageId: second.packageId, revisionId: second.revisionId },
        ],
      });
      const sync = { projectId, destinationEnvironmentId: input.destinationEnvironmentId };
      linkedAccess = "read-only";
      writable = false;
      expect((yield* transfer.syncProject({ ...sync, dryRun: true })).missing).toHaveLength(2);
      expect(yield* destination.listPackages()).toEqual([]);
      expect(
        yield* transfer.syncProject({ ...sync, dryRun: false }).pipe(Effect.flip),
      ).toMatchObject({ reason: "transfer-denied" });
      writable = true;
      linkedAccess = "full-access";
      yield* transfer.syncProject({ ...sync, dryRun: false }).pipe(Effect.flip);
      expect((yield* transfer.syncProject(sync)).missing).toEqual([
        { packageId: second.packageId, revisionId: second.revisionId },
      ]);
      expect((yield* transfer.syncProject({ ...sync, dryRun: false })).transferred).toHaveLength(1);
      expect((yield* transfer.syncProject({ ...sync, dryRun: false })).missing).toEqual([]);
      omitVerification = true;
      expect(yield* transfer.syncProject(sync).pipe(Effect.flip)).toMatchObject({
        reason: "transfer-unavailable",
      });
      omitVerification = false;
      const local = yield* destination.openRevision(input);
      const digest = local.revision.files
        .find((file) => file.path === "inert.txt")!
        .sha256.slice(7);
      yield* fs.remove(`${local.blobsDir}/${digest.slice(0, 2)}/${digest}`);
      expect(yield* transfer.syncProject(sync).pipe(Effect.flip)).toMatchObject({
        reason: "transfer-unavailable",
      });
      const received = yield* transfer.send({ ...input, confirmed: true });
      expect(received.summary.revisionId).toBe(input.revisionId);
      expect((yield* transfer.preview(input)).destination.alreadyImported).toBe(true);
      expect((yield* transfer.send({ ...input, confirmed: true })).summary).toEqual(
        received.summary,
      );
      for (const failure of [
        "permission",
        "revoked",
        "old-server",
        "expired",
        "read-only",
        "offline",
        "identity",
        "standalone-agent",
      ] as const) {
        destinationIdentity =
          failure === "identity"
            ? EnvironmentId.make("wrong-fixture")
            : input.destinationEnvironmentId;
        peerSession = failure !== "standalone-agent";
        reachable = failure !== "offline";
        writable = failure !== "permission";
        authenticated = failure !== "revoked";
        supported = failure !== "old-server";
        expired = failure === "expired";
        linkedAccess = failure === "read-only" ? "read-only" : "full-access";
        const outcome = yield* transfer.send({ ...input, confirmed: true }).pipe(Effect.result);
        expect(Result.isFailure(outcome), failure).toBe(true);
        expect((yield* source.listPackages()).length).toBe(2);
      }
      expect((yield* destination.listPackages())[0]?.revisions).toHaveLength(1);

      // Authored portable broker MCP packages transfer with identical revisionId/bytes and stay unselected/blocked on destination.
      destinationIdentity = input.destinationEnvironmentId;
      peerSession = true;
      reachable = true;
      writable = true;
      authenticated = true;
      supported = true;
      expired = false;
      linkedAccess = "full-access";
      const sourceMgmt = Context.get(a, LibraryManagement.LibraryManagement);
      const authored = yield* sourceMgmt.authorMcpPackage({
        packageId: "acme.remote-mcp" as LibraryPackageId,
        name: "Remote MCP",
        version: "1.0.0",
        componentId: "remote" as LibraryComponentId,
        definition: {
          type: "http",
          url: "https://mcp.example.com/v1",
          auth: "secret",
          headers: { authorization: { secret: "REMOTE_TOKEN" } },
        },
      });
      const transferInput = {
        packageId: authored.summary.packageId,
        revisionId: authored.summary.revisionId,
        destinationEnvironmentId: input.destinationEnvironmentId,
      };
      expect((yield* transfer.preview(transferInput)).destination.alreadyImported).toBe(false);
      const transferred = yield* transfer.send({ ...transferInput, confirmed: true });
      expect(transferred.summary.revisionId).toBe(authored.summary.revisionId);
      const srcBytes = yield* source.readRevisionFile({
        packageId: authored.summary.packageId,
        revisionId: authored.summary.revisionId,
        path: "t3-mcp.json",
      });
      const dstBytes = yield* destination.readRevisionFile({
        packageId: authored.summary.packageId,
        revisionId: authored.summary.revisionId,
        path: "t3-mcp.json",
      });
      expect(dstBytes).toEqual(srcBytes);
      const resolvedOnDest = yield* destination.resolveSelectionEntries({
        entries: [
          { packageId: authored.summary.packageId, revisionId: authored.summary.revisionId },
        ],
      });
      expect(resolvedOnDest.blockedMcp).toEqual([
        {
          packageId: authored.summary.packageId,
          revisionId: authored.summary.revisionId,
          componentId: "remote",
          reason: "broker-required",
        },
      ]);
    }).pipe(Effect.scoped),
);
