import { type ServerConfig, EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  resolveServerUpdateAvailability,
  selectServerUpdateChecker,
} from "./serverUpdateAvailability";

const id = EnvironmentId.make;

describe("selectServerUpdateChecker", () => {
  const host = (name: string, serverUpdateReadiness: boolean) => ({
    environmentId: id(name),
    config: {
      environment: { capabilities: { repositoryIdentity: true, serverUpdateReadiness } },
    } as unknown as ServerConfig,
  });

  it("asks the machine itself, else a machine that can answer for it, else nobody", () => {
    const target = host("old", false);
    const capable = host("capable", true);
    expect(selectServerUpdateChecker(capable, [target, capable])).toEqual({
      environmentId: "capable",
      asksItself: true,
    });
    expect(selectServerUpdateChecker(target, [target, capable])).toEqual({
      environmentId: "capable",
      asksItself: false,
    });
    expect(selectServerUpdateChecker(target, [target])).toBeNull();
  });
});

describe("resolveServerUpdateAvailability", () => {
  it.each([
    ["available", true, "available"],
    ["unpublished", true, "unpublished"],
    ["unpublished", false, "unpublished"],
    ["blocked", true, "blocked"],
    // Another machine's missing GitHub login says nothing about this one.
    ["blocked", false, "unverified"],
    ["unknown", true, "unverified"],
  ] as const)("%s, asked itself %s: %s", (status, asksItself, expected) => {
    expect(resolveServerUpdateAvailability({ status, reason: "why" }, asksItself).status).toBe(
      expected,
    );
  });
});
