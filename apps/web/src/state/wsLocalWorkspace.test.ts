import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { localWorkspaceEnvironmentId } from "./wsLocalWorkspace";

const bundled = EnvironmentId.make("bundled");
const service = EnvironmentId.make("this-computer-service");
const remote = EnvironmentId.make("other-machine");

describe("localWorkspaceEnvironmentId", () => {
  it.each([
    [
      "the bundled environment while it exists",
      bundled,
      [bundled, remote],
      "bundled",
      true,
      bundled,
    ],
    [
      "the bundled environment over a same-ID service",
      bundled,
      [remote, service, bundled],
      "this-computer-service",
      true,
      bundled,
    ],
    [
      "this computer's service with the bundled one off",
      null,
      [remote, service],
      "this-computer-service",
      true,
      service,
    ],
    [
      "no environment without this computer's service",
      null,
      [remote],
      "this-computer-service",
      true,
      null,
    ],
    ["no remote environment of another ID", null, [remote], "unrelated", true, null],
    ["no environment before the host ID is read", null, [remote, service], null, true, null],
    [
      "no environment outside the desktop app",
      null,
      [service],
      "this-computer-service",
      false,
      null,
    ],
    ["the page's primary outside the desktop app", bundled, [bundled], null, false, bundled],
  ] as const)(
    "picks %s",
    (_, primaryEnvironmentId, environmentIds, hostEnvironmentId, isDesktopRenderer, expected) => {
      expect(
        localWorkspaceEnvironmentId({
          primaryEnvironmentId,
          environmentIds,
          hostEnvironmentId,
          isDesktopRenderer,
        }),
      ).toBe(expected);
    },
  );
});
