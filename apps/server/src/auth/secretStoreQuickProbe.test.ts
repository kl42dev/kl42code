import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { acquireIsolatedHomeFixture, seedLayoutKey } from "./secretStoreIsolation.testkit.ts";
import { SECRET_STORE_LAYOUT_FILENAME } from "./secretStoreJournal.ts";
import { probeUntouchedSecretStore } from "./secretStoreQuickProbe.ts";

const settledLegacy = '{"version":1,"phase":"legacy"}\n';

it.layer(NodeServices.layer)("settled legacy quick probe", (it) => {
  it.effect.each(["environment-restore-journal.json", "environment-restore-journal.json.next"])(
    "fences restore on presence of %s",
    (name) =>
      Effect.gen(function* () {
        const fixture = yield* acquireIsolatedHomeFixture("t3-quick-restore-", {
          createStateDir: true,
        });
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.symlink(
          path.join(fixture.stateDir, "missing"),
          path.join(fixture.stateDir, name),
        );
        expect(probeUntouchedSecretStore(fixture.stateDir)).toBe("restore_journal");
      }),
  );

  it.effect.each(["missing", "directory"])(
    "admits an exact settled marker with a %s legacy store and an unused key",
    (legacy) =>
      Effect.gen(function* () {
        const fixture = yield* acquireIsolatedHomeFixture("t3-quick-legacy-", {
          createStateDir: true,
        });
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        if (legacy === "directory")
          yield* fs.makeDirectory(path.join(fixture.stateDir, "secrets"), { mode: 0o700 });
        yield* fs.writeFileString(
          path.join(fixture.stateDir, SECRET_STORE_LAYOUT_FILENAME),
          settledLegacy,
          { mode: 0o600 },
        );
        yield* Effect.sync(() => seedLayoutKey(fixture.baseDir));
        expect(probeUntouchedSecretStore(fixture.stateDir)).toBe("legacy");
      }),
  );

  it.effect.each([
    ["no newline", settledLegacy.trimEnd()],
    ["extra newline", settledLegacy + "\n"],
    ["BOM", "\ufeff" + settledLegacy],
    ["alternate spelling", '{"phase":"legacy","version":1}\n'],
    ["cleanup owed", '{"version":1,"phase":"legacy","cleanupOperationId":"fixture"}\n'],
    ["wrong version", '{"version":2,"phase":"legacy"}\n'],
    ["linked marker", settledLegacy],
  ] as const)("leaves a marker with %s to the runtime", ([label, contents]) =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-quick-marker-", {
        createStateDir: true,
      });
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const marker = path.join(fixture.stateDir, SECRET_STORE_LAYOUT_FILENAME);
      if (label === "linked marker") {
        const target = path.join(fixture.fixtureRoot, "marker");
        yield* fs.writeFileString(target, contents, { mode: 0o600 });
        yield* fs.symlink(target, marker);
      } else {
        yield* fs.writeFileString(marker, contents, { mode: 0o600 });
      }
      expect(probeUntouchedSecretStore(fixture.stateDir)).toBeUndefined();
    }),
  );

  it.effect.each([
    ["secrets", "state"],
    ["secrets-v2", "state"],
    ["secret-store-layout.json.next", "state"],
    [".secret-store-transition", "state"],
    [".secret-migrate", "state"],
    [".server-secret-store-key.v1.next", "key"],
  ] as const)("leaves an exact marker with a leftover %s to the runtime", ([name, location]) =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-quick-leftover-", {
        createStateDir: true,
      });
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.writeFileString(
        path.join(fixture.stateDir, SECRET_STORE_LAYOUT_FILENAME),
        settledLegacy,
        { mode: 0o600 },
      );
      const directory =
        location === "state" ? fixture.stateDir : path.join(fixture.baseDir, "private-keys");
      if (location === "key") yield* fs.makeDirectory(directory, { mode: 0o700 });
      yield* fs.writeFileString(path.join(directory, name), "fixture");
      expect(probeUntouchedSecretStore(fixture.stateDir)).toBeUndefined();
    }),
  );
});
