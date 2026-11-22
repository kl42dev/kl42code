import type { LibraryPackageId, LibraryRevisionId } from "@t3tools/contracts/library";
import * as Result from "effect/Result";
import { computeRevisionId, sha256Digest } from "./libraryRevision.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as ServerConfig from "../config.ts";
import * as PackageLibrary from "./PackageLibrary.ts";

const endpoint = () =>
  PackageLibrary.layer.pipe(
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "library-portable-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.fresh,
  );

it.effect(
  "transfers exact immutable bytes between isolated libraries, preserves modes and retries idempotently",
  () =>
    Effect.gen(function* () {
      const a = yield* endpoint().pipe(Layer.build);
      const b = yield* endpoint().pipe(Layer.build);
      const source = Context.get(a, PackageLibrary.PackageLibrary);
      const destination = Context.get(b, PackageLibrary.PackageLibrary);
      const fs = Context.get(a, FileSystem.FileSystem);
      const root = yield* fs.makeTempDirectoryScoped();
      yield* fs.writeFileString(
        `${root}/t3-package.json`,
        JSON.stringify({
          schemaVersion: 1,
          packageId: "inert",
          components: [{ id: "support", kind: "support", path: "script.sh" }],
        }),
      );
      yield* fs.writeFileString(`${root}/script.sh`, "#!/bin/sh\nexit 99\n");
      yield* fs.chmod(`${root}/script.sh`, 0o755);
      const imported = yield* source.importDirectory({ sourcePath: root });
      const revision = yield* source.exportPortable(imported.revision);
      const received = yield* destination.importPortable({ ...imported.revision, revision });
      expect(received.created).toBe(true);
      expect((yield* destination.importPortable({ ...imported.revision, revision })).created).toBe(
        false,
      );
      expect(yield* destination.exportPortable(received.revision)).toEqual(revision);
      expect(revision.files.find(({ file }) => file.path === "script.sh")?.file.executable).toBe(
        true,
      );
      const corrupt = {
        ...revision,
        files: revision.files.map((entry) =>
          entry.file.path === "script.sh" ? { ...entry, contentBase64: "YmFk" } : entry,
        ),
      };
      expect(
        (yield* destination
          .importPortable({ ...imported.revision, revision: corrupt })
          .pipe(Effect.flip))._tag,
      ).toBe("LibraryPortableInvalidError");
    }).pipe(Effect.scoped),
);

it.effect("rejects forged envelopes before writing destination blobs or records", () =>
  Effect.gen(function* () {
    const context = yield* endpoint().pipe(Layer.build);
    const library = Context.get(context, PackageLibrary.PackageLibrary);
    const fs = Context.get(context, FileSystem.FileSystem);
    const state = Context.get(context, ServerConfig.ServerConfig);
    const manifest = JSON.stringify({
      schemaVersion: 1,
      packageId: "inert",
      components: [{ id: "support", kind: "support", path: "payload.txt" }],
    });
    const file = (path: string, content: string) => ({
      file: {
        path,
        size: Buffer.byteLength(content),
        executable: false,
        sha256: sha256Digest(content),
      },
      contentBase64: Buffer.from(content).toString("base64"),
    });
    const original = [file("t3-package.json", manifest), file("payload.txt", "inert")];
    const envelope = (files = original) => ({
      schemaVersion: 1 as const,
      packageId: "inert" as LibraryPackageId,
      revisionId: computeRevisionId(files.map((entry) => entry.file)),
      files,
    });
    const revisions = [
      { ...envelope(), packageId: "another" as LibraryPackageId },
      { ...envelope(), revisionId: `sha256:${"0".repeat(64)}` as LibraryRevisionId },
      envelope([
        original[0]!,
        { ...original[1]!, contentBase64: Buffer.from("wrong").toString("base64") },
      ]),
      envelope([
        original[0]!,
        { ...original[1]!, file: { ...original[1]!.file, size: 8 * 1024 * 1024 + 1 } },
      ]),
      envelope([original[0]!, { ...original[1]!, contentBase64: "aW5lcnR=" }]),
      envelope([...original, original[1]!]),
      envelope([...original, file("PAYLOAD.txt", "collision")]),
      envelope([...original, file("payload.txt/child", "collision")]),
      envelope([...original, file(".ENV", "fixture")]),
      envelope([...original, file("auth.json", "fixture")]),
      envelope([...original, file(".GIT/config", "fixture")]),
      envelope([...original, file(".git-credentials", "fixture")]),
      envelope([...original, file("../escape", "fixture")]),
      envelope([original[1]!]),
      envelope([file("t3-package.json", "{}"), original[1]!]),
      envelope([
        file("t3-package.json", manifest.replace('"payload.txt"', '"missing"')),
        original[1]!,
      ]),
      envelope([...original, ...Array.from({ length: 2048 }, (_, i) => file(`file-${i}`, ""))]),
    ];
    for (const revision of revisions) {
      const result = yield* library
        .importPortable({
          packageId: "inert" as LibraryPackageId,
          revisionId: revision.revisionId,
          revision,
        })
        .pipe(Effect.result);
      expect(Result.isFailure(result)).toBe(true);
      expect(yield* library.listPackages()).toEqual([]);
      expect(yield* fs.exists(`${state.stateDir}/library/blobs`)).toBe(false);
    }
  }).pipe(Effect.scoped),
);

it.effect(
  "refuses corrupt or missing source revisions and caps large local revisions before reading their payload",
  () =>
    Effect.gen(function* () {
      const context = yield* endpoint().pipe(Layer.build);
      const library = Context.get(context, PackageLibrary.PackageLibrary);
      const fs = Context.get(context, FileSystem.FileSystem);
      const config = Context.get(context, ServerConfig.ServerConfig);
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      yield* fs.writeFileString(
        `${root}/t3-package.json`,
        JSON.stringify({
          schemaVersion: 1,
          packageId: "inert",
          components: [{ id: "support", kind: "support", path: "payload" }],
        }),
      );
      yield* fs.writeFileString(`${root}/payload`, "payload");
      const imported = yield* library.importDirectory({ sourcePath: root });
      const envelope = yield* library.exportPortable(imported.revision);
      const descriptor = envelope.files.find(({ file }) => file.path === "payload")!.file;
      const hex = descriptor.sha256.slice(7);
      yield* fs.writeFileString(
        `${config.stateDir}/library/blobs/sha256/${hex.slice(0, 2)}/${hex}`,
        "corrupt",
      );
      expect(
        Result.isFailure(yield* library.exportPortable(imported.revision).pipe(Effect.result)),
      ).toBe(true);
      expect(
        Result.isFailure(
          yield* library
            .exportPortable({
              ...imported.revision,
              revisionId: `sha256:${"0".repeat(64)}` as LibraryRevisionId,
            })
            .pipe(Effect.result),
        ),
      ).toBe(true);
      yield* fs.writeFileString(`${root}/payload`, "large".repeat((8 * 1024 * 1024) / 4));
      const large = yield* library.importDirectory({ sourcePath: root });
      expect(
        Result.isFailure(yield* library.exportPortable(large.revision).pipe(Effect.result)),
      ).toBe(true);
      expect((yield* library.listPackages())[0]?.revisions).toHaveLength(2);
    }).pipe(Effect.scoped),
);
