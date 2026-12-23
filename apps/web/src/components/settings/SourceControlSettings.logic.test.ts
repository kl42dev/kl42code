import { EnvironmentId, type SourceControlDiscoveryResult } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { gitAdvisoryEnvironments } from "./SourceControlSettings.logic";

const primary = { environmentId: EnvironmentId.make("primary"), label: "Primary" };
const secondary = { environmentId: EnvironmentId.make("secondary"), label: "Secondary" };
const qualified: SourceControlDiscoveryResult = {
  versionControlSystems: [],
  sourceControlProviders: [],
};
const old = { ...qualified, gitAdvisory: "settings-channel-unavailable" } as const;

it.each([
  ["only the secondary host warns", qualified, old, ["Secondary"]],
  ["both hosts warn", old, old, ["Primary", "Secondary"]],
  ["neither host warns", qualified, qualified, []],
] as const)("%s", (_name, primaryResult, secondaryResult, expectedLabels) => {
  const discovery = new Map([
    [primary.environmentId, primaryResult],
    [secondary.environmentId, secondaryResult],
  ]);
  expect(
    gitAdvisoryEnvironments([primary, secondary], (id) => discovery.get(id) ?? null).map(
      (environment) => environment.label,
    ),
  ).toEqual(expectedLabels);
});
