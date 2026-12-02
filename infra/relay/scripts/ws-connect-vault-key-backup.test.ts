// @effect-diagnostics nodeBuiltinImport:off -- Custody proof uses disposable files and the real age tools.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { expect, it } from "@effect/vitest";

import { generateVaultKey, sealVaultCanary } from "../src/selfHosted/vaultCrypto.ts";
import {
  decodeVaultCanary,
  encodeVaultCanary,
  encodeVaultRing,
} from "../src/selfHosted/vaultKeyFiles.ts";
import { verifyVaultKeyTar } from "./ws-connect-vault-key-backup.ts";

const backupScript = NodeURL.fileURLToPath(
  new URL("./ws-connect-vault-key-backup.sh", import.meta.url),
);

it("prints usage for an invalid invocation without running age", () => {
  const child = NodeChildProcess.spawnSync("sh", [backupScript, "invalid"], {
    encoding: "utf8",
    env: { PATH: process.env["PATH"] },
    stdio: ["ignore", "pipe", "pipe"],
  });
  expect(child.status).toBe(1);
  expect(child.stderr).toContain("Usage: ws-connect-vault-key-backup.sh");
});

it("runs the Node entry point through a symlink", () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vault-entry-"));
  try {
    const entry = NodePath.join(root, "escrow.ts");
    NodeFS.symlinkSync(
      NodeURL.fileURLToPath(new URL("./ws-connect-vault-key-backup.ts", import.meta.url)),
      entry,
    );
    const child = NodeChildProcess.spawnSync(process.execPath, [entry, "invalid"], {
      cwd: root,
      encoding: "utf8",
      env: { PATH: process.env["PATH"] },
      stdio: ["ignore", "pipe", "pipe"],
    });
    expect(child.status).toBe(1);
    expect(child.stderr).toContain("Usage: ws-connect-vault-key-backup.sh");
  } finally {
    NodeFS.rmSync(root, { force: true, recursive: true });
  }
});

it("proves independent age custody, exact inventory and atomic recovery without clear scratch", () => {
  const root = NodeFS.mkdtempSync(
    NodePath.join(NodeFS.realpathSync(NodeOS.tmpdir()), "vault-escrow-"),
  );
  try {
    const directory = (name: string) => {
      const path = NodePath.join(root, name);
      NodeFS.mkdirSync(path, { mode: 0o700 });
      return path;
    };
    const source = directory("stage");
    const custody = directory("custody");
    const output = directory("archives");
    const restore = directory("restore");
    const scratch = directory("tmp");
    const bin = directory("bin");
    const env = {
      PATH: process.env["PATH"],
      HOME: directory("home"),
      TMPDIR: scratch,
      T3CODE_HOME: directory("base"),
      XDG_CONFIG_HOME: directory("config"),
      XDG_RUNTIME_DIR: directory("run"),
    };

    function identity(name: string) {
      const file = NodePath.join(custody, name);
      const generated = NodeChildProcess.spawnSync("age-keygen", ["-o", file], {
        env,
        stdio: "ignore",
      });
      expect(generated.status).toBe(0);
      NodeFS.chmodSync(file, 0o600);
      const publicRecipient = NodeChildProcess.execFileSync("age-keygen", ["-y", file], {
        env,
        encoding: "utf8",
      }).trim();
      const recipientFile = NodePath.join(custody, name + ".recipient");
      NodeFS.writeFileSync(recipientFile, "# Independent custodian\n" + publicRecipient + "\n");
      return { file, recipientFile, publicRecipient };
    }

    const vault = identity("vault identity ;&$");
    const database = identity("database");
    const activeKeyId = NodeCrypto.randomUUID();
    const key = generateVaultKey();
    const ringFile = NodePath.join(source, "keyring.json");
    const canaryFile = NodePath.join(source, "canary.json");
    const ringBytes = encodeVaultRing({
      generation: 1n,
      activeKeyId,
      keys: new Map([[activeKeyId, key]]),
    });
    const ringDigest = NodeCrypto.createHash("sha256").update(ringBytes).digest();
    try {
      NodeFS.writeFileSync(ringFile, ringBytes, { mode: 0o600 });
    } finally {
      ringBytes.fill(0);
    }
    NodeFS.writeFileSync(canaryFile, encodeVaultCanary(sealVaultCanary(activeKeyId, key)), {
      mode: 0o600,
    });

    const age = NodeChildProcess.execFileSync("sh", ["-c", "command -v age"], {
      env,
      encoding: "utf8",
    }).trim();
    NodeFS.writeFileSync(
      NodePath.join(bin, "age"),
      `#!/usr/bin/env node
const fs = require("node:fs");
const child = require("node:child_process");
const directories = ${JSON.stringify([scratch, env.HOME, env.T3CODE_HOME, env.XDG_CONFIG_HOME, env.XDG_RUNTIME_DIR])};
const source = ${JSON.stringify(source)};
const output = ${JSON.stringify(output)};
if (directories.some((path) => fs.readdirSync(path).length !== 0)
    || fs.readdirSync(source).length !== 2
    || fs.readdirSync(output).some((name) => !name.endsWith(".tar.age"))) process.exit(91);
const result = child.spawnSync(${JSON.stringify(age)}, process.argv.slice(2), { stdio: "inherit" });
process.exit(result.status ?? 92);
`,
      { mode: 0o700 },
    );
    function runWith(config: NodeJS.ProcessEnv, ...args: string[]) {
      return NodeChildProcess.spawnSync("sh", [backupScript, ...args], {
        cwd: root,
        env: { ...env, ...config, PATH: bin + NodePath.delimiter + env.PATH },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    }

    function run(...args: string[]) {
      return runWith({}, ...args);
    }

    const backup = [
      "backup",
      "--key-file",
      ringFile,
      "--canary-file",
      canaryFile,
      "--recipient-file",
      vault.recipientFile,
      "--output-dir",
      output,
      "--forbid-recipient-file",
    ];
    expect(run(...backup, vault.recipientFile).status).toBe(1);
    const sameRecipient = NodePath.join(custody, "same-recipient");
    NodeFS.writeFileSync(sameRecipient, vault.publicRecipient.toUpperCase() + "\n");
    expect(run(...backup, sameRecipient).status).toBe(1);
    expect(NodeFS.readdirSync(output)).toEqual([]);
    const encrypted = run(...backup, database.recipientFile);
    expect(encrypted.stderr).toBe("");
    expect(encrypted.status).toBe(0);
    const archive = encrypted.stdout.trim();
    expect(NodePath.dirname(archive)).toBe(output);
    expect(NodeFS.statSync(archive).mode & 0o777).toBe(0o600);

    const unusualName = "-vault escrow ;&$.tar.age";
    NodeFS.copyFileSync(archive, NodePath.join(root, unusualName));
    expect(run("verify", "--identity-file", vault.file, "--", unusualName).status).toBe(0);
    const archiveCopy = NodePath.join(custody, "custodian-copy.tar.age");
    NodeFS.copyFileSync(archive, archiveCopy);
    expect(run("verify", archiveCopy, "--identity-file", database.file).status).toBe(1);
    expect(
      run("verify", archiveCopy, "--identity-file", vault.file, "--expected-generation", "2")
        .status,
    ).toBe(1);
    expect(
      run(
        "verify",
        archiveCopy,
        "--identity-file",
        vault.file,
        "--expected-active-key-id",
        NodeCrypto.randomUUID(),
      ).status,
    ).toBe(1);
    const verified = run(
      "verify",
      archiveCopy,
      "--identity-file",
      vault.file,
      "--expected-generation",
      "1",
      "--expected-active-key-id",
      activeKeyId,
    );
    expect(verified.stderr).toBe("");
    expect(verified.status).toBe(0);
    expect(verified.stdout).toBe(JSON.stringify({ generation: "1", activeKeyId }) + "\n");
    expect(NodeFS.readdirSync(scratch)).toEqual([]);
    expect(
      run(
        "restore",
        archiveCopy,
        "--identity-file",
        vault.file,
        "--target-file",
        NodePath.join(custody, "CUSTODIAN-COPY.TAR.AGE"),
        "--force",
      ).status,
    ).toBe(1);

    const custodyAlias = NodePath.join(root, "custody-alias");
    NodeFS.symlinkSync(custody, custodyAlias);
    const archiveLink = NodePath.join(restore, "archive-link");
    NodeFS.linkSync(archiveCopy, archiveLink);
    for (const [source, destination] of [
      [NodePath.join(custodyAlias, NodePath.basename(archiveCopy)), archiveCopy],
      [archiveCopy, archiveLink],
    ] as const) {
      expect(
        run(
          "restore",
          source,
          "--identity-file",
          vault.file,
          "--target-file",
          destination,
          "--force",
        ).status,
      ).toBe(1);
    }
    expect(NodeFS.statSync(archiveLink).ino).toBe(NodeFS.statSync(archiveCopy).ino);
    NodeFS.unlinkSync(archiveLink);

    const target = NodePath.join(restore, "keyring.json");
    const restoreArgs = [
      "restore",
      archiveCopy,
      "--identity-file",
      vault.file,
      "--target-file",
      target,
    ];
    for (const config of [
      { WS_CONNECT_VAULT_KEY_FILE: NodePath.join(restore, "live.json") },
      { WS_CONNECT_TEAM_HOST_SIGNING_KEY_FILE: NodePath.join(restore, "signer.pem") },
    ]) {
      expect(runWith(config, ...restoreArgs).status).toBe(1);
      expect(NodeFS.existsSync(target)).toBe(false);
    }
    const restored = run(...restoreArgs);
    expect(restored.stderr).toBe("");
    expect(restored.status).toBe(0);
    expect(
      NodeCrypto.createHash("sha256")
        .update(NodeFS.readFileSync(target))
        .digest()
        .equals(ringDigest),
    ).toBe(true);
    const before = NodeFS.statSync(target);
    expect(before.mode & 0o777).toBe(0o600);
    expect(run(...restoreArgs).status).toBe(1);
    expect(NodeFS.statSync(target).ino).toBe(before.ino);

    const truncated = NodePath.join(custody, "truncated.tar.age");
    const ciphertext = NodeFS.readFileSync(archiveCopy);
    NodeFS.writeFileSync(truncated, ciphertext.subarray(0, -1), { mode: 0o600 });
    expect(
      run("restore", truncated, "--identity-file", vault.file, "--target-file", target, "--force")
        .status,
    ).toBe(1);
    expect(NodeFS.statSync(target).ino).toBe(before.ino);

    const clear = NodeChildProcess.execFileSync(age, ["-d", "-i", vault.file, archiveCopy], {
      env,
    });
    try {
      function checksum(header: Buffer) {
        header.fill(32, 148, 156);
        const sum = header.reduce((total, byte) => total + byte, 0);
        header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, "ascii");
      }

      const extraRecord = Buffer.from(clear.subarray(0, 1024));
      extraRecord.fill(0, 0, 100);
      extraRecord.write("extra.json", "ascii");
      checksum(extraRecord.subarray(0, 512));
      const extraMember = Buffer.concat([
        clear.subarray(0, -1024),
        extraRecord,
        Buffer.alloc(1024),
      ]);
      const trailing = Buffer.concat([clear, Buffer.alloc(512)]);
      trailing[clear.length] = 1;
      const prefixed = Buffer.from(clear);
      prefixed[345] = 97;
      checksum(prefixed.subarray(0, 512));
      try {
        for (const invalid of [extraMember, trailing, prefixed]) {
          expect(() => verifyVaultKeyTar(invalid)).toThrow("invalid manifest or member inventory");
        }
      } finally {
        for (const invalid of [extraRecord, extraMember, trailing, prefixed]) invalid.fill(0);
      }

      const tampered = Buffer.from(clear);
      try {
        const canaryHeader = 2 * 1024;
        const canarySize = Number.parseInt(
          clear.toString("ascii", canaryHeader + 124, canaryHeader + 135),
          8,
        );
        const canaryOffset = canaryHeader + 512;
        const oldCanary = clear.subarray(canaryOffset, canaryOffset + canarySize);
        const decoded = decodeVaultCanary(oldCanary);
        decoded.ciphertext[0] = decoded.ciphertext[0]! ^ 1;
        const changedCanary = encodeVaultCanary(decoded);
        expect(changedCanary.length).toBe(canarySize);
        const oldDigest = NodeCrypto.createHash("sha256").update(oldCanary).digest("hex");
        const changedDigest = NodeCrypto.createHash("sha256").update(changedCanary).digest("hex");
        const digestOffset = tampered.indexOf(oldDigest, 512);
        expect(digestOffset).toBeGreaterThanOrEqual(512);
        expect(digestOffset).toBeLessThan(1024);
        changedCanary.copy(tampered, canaryOffset);
        tampered.write(changedDigest, digestOffset, "ascii");
        expect(() => verifyVaultKeyTar(tampered)).toThrow(
          "The Vault canary does not match the keyring.",
        );
      } finally {
        tampered.fill(0);
      }

      const duplicatedMember = Buffer.concat([clear.subarray(0, 1024), clear]);
      try {
        const forged = NodeChildProcess.execFileSync(age, ["-r", vault.publicRecipient], {
          input: duplicatedMember,
          env,
        });
        const forgedFile = NodePath.join(custody, "duplicate.tar.age");
        NodeFS.writeFileSync(forgedFile, forged, { mode: 0o600 });
        expect(() => verifyVaultKeyTar(duplicatedMember)).toThrow(
          "invalid manifest or member inventory",
        );
        expect(
          run(
            "restore",
            forgedFile,
            "--identity-file",
            vault.file,
            "--target-file",
            target,
            "--force",
          ).status,
        ).toBe(1);
        expect(NodeFS.statSync(target).ino).toBe(before.ino);
      } finally {
        duplicatedMember.fill(0);
      }
    } finally {
      clear.fill(0);
    }

    expect(run(...restoreArgs, "--force").status).toBe(0);
    expect(NodeFS.statSync(target).ino).not.toBe(before.ino);
    expect(NodeFS.statSync(target).mode & 0o777).toBe(0o600);
    expect(
      NodeCrypto.createHash("sha256")
        .update(NodeFS.readFileSync(target))
        .digest()
        .equals(ringDigest),
    ).toBe(true);
    expect(NodeFS.readdirSync(restore)).toEqual(["keyring.json"]);
  } finally {
    NodeFS.rmSync(root, { force: true, recursive: true });
  }
});
