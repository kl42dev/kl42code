// @effect-diagnostics nodeBuiltinImport:off - Fault fixtures inspect disposable filesystem images directly.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { createLocalKey, observeLocalKey, discardLocalKeyTemp } from "./LocalKeyStore.ts";
import { openSecretStoreHome } from "./secretStoreFiles.ts";
import { acquireIsolatedHomeFixture } from "./secretStoreIsolation.testkit.ts";

const keyName = "server-secret-store-key.v1";
const tempName = ".server-secret-store-key.v1.next";

it.effect("publishes the exact private key frame and reopens the same key", () =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-vault-key-", { createStateDir: true });
    using home = openSecretStoreHome(fixture.baseDir, fixture.stateDir);
    using created = createLocalKey(home, () => {});
    const directory = NodePath.join(fixture.baseDir, "private-keys");
    const stat = NodeFS.statSync(NodePath.join(directory, keyName));
    const frame = NodeFS.readFileSync(NodePath.join(directory, keyName));
    try {
      expect(stat.mode & 0o777).toBe(0o600);
      expect(NodeFS.statSync(directory).mode & 0o777).toBe(0o700);
      expect(frame.length).toBe(53);
      expect(frame.subarray(0, 5).equals(Buffer.from("T3SK\x01"))).toBe(true);
      expect(frame[11]! >> 4).toBe(4);
      expect(frame[13]! >> 6).toBe(2);
      using observed = observeLocalKey(home, created.id, created.identity);
      expect(observed.key?.identity).toEqual(created.identity);
      expect(frame.subarray(21).equals(created.bytes)).toBe(true);
      expect(() => createLocalKey(home, () => {})).toThrow();
      const temp = NodePath.join(directory, tempName);
      NodeFS.writeFileSync(temp, "", { flag: "wx", mode: 0o600 });
      const barriers: string[] = [];
      expect(() => observed.key!.syncForPrepare((edge) => barriers.push(edge))).toThrow(
        expect.objectContaining({ reason: "unexpected_artifact" }),
      );
      expect(barriers).toEqual([]);
      expect(NodeFS.existsSync(temp)).toBe(true);
    } finally {
      frame.fill(0);
    }
  }),
);

it.effect.each([
  "key-file:before-sync",
  "key-file:after-sync",
  "key-publish:after-link",
  "key-parent:after-sync",
])("keeps the key or a proved unpublished temp at %s", (failure) =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-vault-key-cut-", {
      createStateDir: true,
    });
    using home = openSecretStoreHome(fixture.baseDir, fixture.stateDir);
    expect(() =>
      createLocalKey(home, (boundary) => {
        if (boundary === failure) throw new Error("interrupted");
      }),
    ).toThrow("interrupted");
    using observed = observeLocalKey(home);
    const wasLinked = failure === "key-publish:after-link" || failure === "key-parent:after-sync";
    expect(observed.entry.kind).toBe(wasLinked ? "file" : "absent");
    expect(observed.temp).toBe("owned");
    discardLocalKeyTemp(observed, () => {});
    using next = observeLocalKey(home);
    expect(next.temp).toBeUndefined();
    expect(next.key?.identity).toEqual(observed.key?.identity);
  }),
);

it.effect("preserves a replacement key temp at the last unlink boundary", () =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-vault-key-replaced-", {
      createStateDir: true,
    });
    using home = openSecretStoreHome(fixture.baseDir, fixture.stateDir);
    expect(() =>
      createLocalKey(home, (boundary) => {
        if (boundary === "key-publish:after-link") throw new Error("interrupted");
      }),
    ).toThrow("interrupted");
    using observed = observeLocalKey(home);
    expect(observed.temp).toBe("owned");
    const keys = NodePath.join(fixture.baseDir, "private-keys");
    const temp = NodePath.join(keys, tempName);
    expect(() =>
      discardLocalKeyTemp(observed, (boundary) => {
        if (boundary === "key-temp-observed:after-sync") {
          NodeFS.renameSync(temp, NodePath.join(keys, "fixture-moved-key"));
          NodeFS.writeFileSync(temp, "replacement fixture", { mode: 0o600 });
        }
      }),
    ).toThrow(expect.objectContaining({ reason: "identity_mismatch" }));
    expect(NodeFS.readFileSync(temp, "utf8")).toBe("replacement fixture");
    expect(NodeFS.lstatSync(NodePath.join(keys, keyName)).nlink).toBe(2);
  }),
);

it.effect.each(["symlink", "empty", "wrong-mode", "alien-temp"])(
  "does not regenerate or remove an unexplained %s",
  (change) =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-vault-key-unsafe-", {
        createStateDir: true,
      });
      const parent = NodePath.join(fixture.baseDir, "private-keys");
      NodeFS.mkdirSync(parent, { mode: 0o700 });
      const keyPath = NodePath.join(parent, keyName);
      const tempPath = NodePath.join(parent, tempName);
      if (change === "symlink") NodeFS.symlinkSync(NodePath.join(parent, "missing"), keyPath);
      if (change === "empty") NodeFS.writeFileSync(keyPath, "", { mode: 0o600 });
      if (change === "wrong-mode") NodeFS.writeFileSync(keyPath, Buffer.alloc(53), { mode: 0o644 });
      if (change === "alien-temp")
        NodeFS.writeFileSync(tempPath, "outside the protocol", { mode: 0o600 });
      using home = openSecretStoreHome(fixture.baseDir, fixture.stateDir);
      using observed = observeLocalKey(home);
      expect(observed.key).toBeUndefined();
      if (change === "alien-temp") expect(observed.temp).toBe("foreign");
      expect(() => createLocalKey(home, () => {})).toThrow();
      expect(NodeFS.lstatSync(change === "alien-temp" ? tempPath : keyPath)).toBeDefined();
    }),
);
