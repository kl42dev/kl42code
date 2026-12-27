import { describe, expect, it } from "vite-plus/test";

import {
  cliArchiveFileName,
  cliArchiveTarCommand,
  cliReleaseChannelOf,
  isKl42CodeReleaseVersion,
  isPrivateReleaseVersion,
  isWsReleaseVersion,
  newestCliReleaseVersion,
  parseChecksums,
  privateReleasesRepository,
} from "./cliRelease.ts";

describe("cliRelease", () => {
  it.each([
    ["0.1.8-nightly.20261109.900002", true],
    ["0.1.10-nightly.20261114.ws-900008.3", true],
    ["0.1.8-nightly.20261109.900003", false],
    ["0.1.10-nightly.20261114.4695", false],
    ["0.1.10", false],
    ["0.1.10-nightly.20261114.ws-900008.0", false],
    ["0.1.8-nightly.20261109.900002;echo injected", false],
  ])("recognizes WS release %s as %s", (version, expected) => {
    expect(isWsReleaseVersion(version)).toBe(expected);
  });

  it.each([
    ["0.1.12-nightly.20261227.kl42-900012.1", true],
    ["0.1.12-nightly.20261227.kl42-900012.0", false],
    ["0.1.12-nightly.20261227.kl42-900012.1;echo injected", false],
    ["0.1.12-nightly.20261227.ws-900011.13", false],
    ["0.1.12", false],
  ])("recognizes kl42 Code release %s as %s", (version, expected) => {
    expect(isKl42CodeReleaseVersion(version)).toBe(expected);
  });

  it("names and routes each distribution's archives without falling back to another", () => {
    const kl42 = "0.1.12-nightly.20261227.kl42-900012.1";
    const ws = "0.1.12-nightly.20261227.ws-900011.13";
    const env = { KL42CODE_RELEASES_REPOSITORY: "example/releases" };
    expect(cliArchiveFileName(kl42, "darwin-arm64")).toBe(`kl42code-${kl42}-darwin-arm64.tar.gz`);
    expect(cliArchiveFileName(ws, "darwin-arm64")).toBe(`t3-${ws}-darwin-arm64.tar.gz`);
    expect(cliReleaseChannelOf(kl42)).toBe("nightly");
    expect(privateReleasesRepository(kl42, env)).toBe("example/releases");
    expect(privateReleasesRepository(kl42, {})).toBeUndefined();
    expect(privateReleasesRepository(ws, env)).toBe("klukacin/t3code-ws-releases");
    expect(() => privateReleasesRepository("0.1.12-nightly.20261227.4800", env)).toThrow();
  });

  it.each([
    "0.1.12-nightly.20261227.kl42-90001.1",
    "0.1.12-nightly.20261227.kl42-900012.1+build",
    "0.1.12-nightly.20261227.kl42-900012",
    "0.1.12-nightly.20261227.KL42-900012.1",
    "0.1.12-nightly.20261227.ws-90001.1",
    "0.1.12-nightly.20261227.ws-900011.13+build",
    "0.1.12-kl42-900012.1",
    "0.1.12+kl42-900012.1",
  ])("never names, routes or offers malformed private version %s", (version) => {
    const env = { KL42CODE_RELEASES_REPOSITORY: "example/releases" };
    expect(() => cliArchiveFileName(version, "darwin-arm64")).toThrow(version);
    expect(() => privateReleasesRepository(version, env)).toThrow(version);
    // Private, so no caller falls through to the public releases.
    expect(isPrivateReleaseVersion(version)).toBe(true);
    expect(cliReleaseChannelOf(version)).toBe("nightly");
    expect(newestCliReleaseVersion([{ tag_name: `v${version}` }], "nightly")).toBeUndefined();
  });

  it.each(["0.1.12", "0.1.12-nightly.20261227.4800", "0.1.12-news-1", "1.2.3+build"])(
    "leaves public version %s alone",
    (version) => {
      expect(isPrivateReleaseVersion(version)).toBe(false);
      expect(cliArchiveFileName(version, "linux-x64")).toBe(`t3-${version}-linux-x64.tar.gz`);
    },
  );

  it("parses sha256sum output including binary-mode markers", () => {
    const checksums = parseChecksums(
      [
        `${"a".repeat(64)}  t3-1.2.3-linux-x64.tar.gz`,
        `${"B".repeat(64)} *t3-1.2.3-win32-x64.zip`,
        "not a checksum line",
        "",
      ].join("\n"),
    );
    expect(checksums.get("t3-1.2.3-linux-x64.tar.gz")).toBe("a".repeat(64));
    expect(checksums.get("t3-1.2.3-win32-x64.zip")).toBe("b".repeat(64));
    expect(checksums.size).toBe(2);
  });

  it("extracts with the System32 bsdtar on Windows and plain tar elsewhere", () => {
    expect(cliArchiveTarCommand("linux", {})).toBe("tar");
    expect(cliArchiveTarCommand("win32", { SystemRoot: "D:\\Win" })).toBe(
      "D:\\Win\\System32\\tar.exe",
    );
    expect(cliArchiveTarCommand("win32", {})).toBe("C:\\Windows\\System32\\tar.exe");
  });

  it("picks the newest non-draft release on the requested channel", () => {
    const releases = [
      { tag_name: "v1.2.4-preview.20260912.9", draft: true },
      { tag_name: "v1.2.4-preview.20260912.8" },
      { tag_name: "v1.2.4-nightly.20260912.ws-900002.2" },
      { tag_name: "v1.2.4-nightly.20260912.ws-900002.1" },
      { tag_name: "v1.2.4-nightly.20260912.7" },
      { tag_name: "desktop-preview" },
      { tag_name: "v1.2.3" },
      { tag_name: "v1.2.3-nightly.20260911.2" },
    ];
    expect(newestCliReleaseVersion(releases, "preview")).toBe("1.2.4-preview.20260912.8");
    expect(newestCliReleaseVersion(releases, "nightly")).toBe("1.2.4-nightly.20260912.ws-900002.2");
    expect(newestCliReleaseVersion(releases, "stable")).toBe("1.2.3");
    expect(newestCliReleaseVersion([{ tag_name: "v1.2.3" }], "preview")).toBeUndefined();
  });
});
