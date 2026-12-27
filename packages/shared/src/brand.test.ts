import { describe, expect, it } from "vite-plus/test";

import {
  applyBrandEnvironment,
  assertSignedByTeam,
  BOOT_SERVICE,
  bootServiceIdentityOf,
  BrandConfigurationError,
  LEGACY_APPLE_TEAM_ID,
  LEGACY_BOOT_SERVICE,
  requireAppleTeamId,
  resolveBrandEnv,
  resolveReleasesRepository,
  selectDefaultHomeDirname,
} from "./brand.ts";

describe("brand environment", () => {
  it.each([
    [{ KL42CODE_HOME: "/new", T3CODE_HOME: "/old" }, "/new"],
    [{ T3CODE_HOME: "/old" }, "/old"],
    [{ KL42CODE_HOME: " ", T3CODE_HOME: "/old" }, "/old"],
    [{ KL42CODE_HOME: "" }, undefined],
  ])("reads the home of %j as %s", (env, expected) => {
    expect(resolveBrandEnv(env, "HOME")).toBe(expected);
  });

  it("moves settings onto the T3CODE names so a child's own T3CODE_HOME cannot be redirected", () => {
    const env = {
      KL42CODE_HOME: "/new",
      T3CODE_HOME: "/old",
      KL42CODE_LAN: "false",
      KL42CODE_PORT: "",
      T3CODE_PORT: "3773",
      KL42CODE_RELEASES_REPOSITORY: "example/releases",
    };
    expect(applyBrandEnvironment(env)).toBe(env);
    expect(env).toEqual({
      T3CODE_HOME: "/new",
      T3CODE_LAN: "false",
      T3CODE_PORT: "3773",
      KL42CODE_RELEASES_REPOSITORY: "example/releases",
    });
  });

  it("keeps the home a service unit names over an ambient KL42CODE_HOME", () => {
    const managed = (env: Record<string, string>) =>
      applyBrandEnvironment(env, { managedHome: true });
    expect(managed({ KL42CODE_HOME: "/ambient", T3CODE_HOME: "/unit" })).toEqual({
      T3CODE_HOME: "/unit",
    });
    expect(managed({ KL42CODE_HOME: "/ambient", T3CODE_HOME: " " })).toEqual({
      T3CODE_HOME: "/ambient",
    });
  });
});

it.each([
  { brandHasDatabase: false, legacyInUse: false, expected: ".kl42code" },
  { brandHasDatabase: false, legacyInUse: true, expected: ".t3" },
  { brandHasDatabase: true, legacyInUse: true, expected: ".kl42code" },
  { brandHasDatabase: true, legacyInUse: false, expected: ".kl42code" },
])("chooses $expected (migrated $brandHasDatabase, legacy $legacyInUse)", (row) => {
  expect(selectDefaultHomeDirname(row)).toBe(row.expected);
});

it("recognizes both service generations by their unit file", () => {
  for (const identity of [BOOT_SERVICE, LEGACY_BOOT_SERVICE]) {
    for (const file of [identity.systemdUnit, identity.launchdPlist, identity.windowsTaskFile]) {
      expect(bootServiceIdentityOf(file)).toBe(identity);
    }
  }
});

describe("release configuration", () => {
  it("has no default releases repository and rejects anything but owner/repo", () => {
    expect(resolveReleasesRepository({})).toBeUndefined();
    expect(resolveReleasesRepository({ KL42CODE_RELEASES_REPOSITORY: "example/releases" })).toBe(
      "example/releases",
    );
    // The name is interpolated into the remote SSH launch script.
    for (const value of ["releases", "a/b; rm -rf /", "a/b/c", "$(id)/b", "a/b\nc"]) {
      expect(() => resolveReleasesRepository({ KL42CODE_RELEASES_REPOSITORY: value })).toThrow(
        BrandConfigurationError,
      );
    }
  });

  it.each([
    undefined,
    "",
    " ",
    "SHORT",
    LEGACY_APPLE_TEAM_ID,
    LEGACY_APPLE_TEAM_ID.toLowerCase(),
    "ARK85ZXQ4Z",
  ])("refuses to sign with team %j", (teamId) => {
    expect(() => requireAppleTeamId({ KL42CODE_APPLE_TEAM_ID: teamId })).toThrow(
      BrandConfigurationError,
    );
  });

  it("accepts only a signature from the required team", () => {
    const teamId = requireAppleTeamId({ KL42CODE_APPLE_TEAM_ID: " ABCDE12345 " });
    expect(teamId).toBe("ABCDE12345");
    assertSignedByTeam("Identifier=t3\nTeamIdentifier=ABCDE12345\n", teamId);
    for (const output of [`TeamIdentifier=${LEGACY_APPLE_TEAM_ID}`, "TeamIdentifier=not set", ""]) {
      expect(() => assertSignedByTeam(output, teamId)).toThrow(BrandConfigurationError);
    }
  });
});
