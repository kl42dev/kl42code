import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import { describe, expect, it } from "vite-plus/test";

import capabilities from "./__fixtures__/skillsS1Capabilities.json" with { type: "json" };
import { ExecutionEnvironmentCapabilities, ExecutionEnvironmentDescriptor } from "./environment.ts";

const decodeDescriptor = Schema.decodeUnknownSync(ExecutionEnvironmentDescriptor);

const descriptor = {
  environmentId: "environment-1",
  label: "Local",
  platform: { os: "darwin", arch: "arm64" },
  serverVersion: "0.0.32",
  capabilities: { repositoryIdentity: true },
} as const;

describe("ExecutionEnvironmentDescriptor", () => {
  it("negotiates foreground Stop with older team hosts and clients", () => {
    const decode = Schema.decodeUnknownSync(ExecutionEnvironmentCapabilities);
    const before = { repositoryIdentity: false, teamHostAccess: 1 };
    const after = { ...before, teamHostForegroundStop: 1 };
    expect(decode(before)).toEqual(before);
    expect(decode(after)).toEqual(after);
    expect(() => decode({ ...before, teamHostForegroundStop: 2 })).toThrow();
    const legacy = Schema.decodeUnknownSync(
      ExecutionEnvironmentCapabilities.mapFields(Struct.omit(["teamHostForegroundStop"])),
    );
    expect(legacy(after)).toEqual(before);
  });

  it("reads absent, enabled and explicitly off Skills capabilities", () => {
    for (const fixture of [
      capabilities.environmentBefore,
      capabilities.environmentNoCatalog,
      capabilities.environmentAfter,
      capabilities.environmentOff,
    ]) {
      expect(decodeDescriptor({ ...descriptor, capabilities: fixture }).capabilities).toEqual({
        repositoryIdentity: false,
        ...fixture,
      });
    }
    const decodeBeforeS1 = Schema.decodeUnknownSync(
      ExecutionEnvironmentCapabilities.mapFields(
        Struct.omit(["skillInventory", "projectDriverPromptPins"]),
      ),
    );
    expect(decodeBeforeS1(capabilities.environmentAfter)).toEqual({
      repositoryIdentity: false,
      ...capabilities.environmentBefore,
    });
  });

  it("decodes old, recognized and future manual installation descriptors", () => {
    expect(decodeDescriptor(descriptor).capabilities.serverInstallation).toBeUndefined();
    for (const installation of [
      { kind: "npx" },
      { kind: "npm-global", prefix: "/opt/node" },
      { kind: "t3-launcher", launcher: "/opt/bin/t3", baseDir: "/data/t3" },
    ]) {
      expect(
        decodeDescriptor({
          ...descriptor,
          capabilities: { ...descriptor.capabilities, serverInstallation: installation },
        }).capabilities.serverInstallation,
      ).toEqual(installation);
    }
    const spaced = { kind: "t3-launcher", launcher: "/opt/bin/t3 ", baseDir: " /data/t3 " };
    expect(
      decodeDescriptor({
        ...descriptor,
        capabilities: { ...descriptor.capabilities, serverInstallation: spaced },
      }).capabilities.serverInstallation,
    ).toEqual(spaced);
    for (const installation of [
      { kind: "future-manager" },
      { kind: "npm-global" },
      { kind: "t3-launcher", launcher: "t3" },
    ]) {
      expect(
        decodeDescriptor({
          ...descriptor,
          capabilities: { ...descriptor.capabilities, serverInstallation: installation },
        }).capabilities.serverInstallation,
      ).toBeUndefined();
    }
  });
});
