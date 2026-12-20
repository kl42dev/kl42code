import type { EnvironmentId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import type { WorkspaceEnvironment } from "../../state/workspaceModel";
import {
  buildHomeListFilterMenuItems,
  homeListFilterEnvironments,
  threadListFilterChoices,
} from "./home-list-filter-menu";

function environment(
  environmentId: string,
  environmentLabel: string,
  isEnabled: boolean,
): WorkspaceEnvironment {
  return {
    environmentId: environmentId as EnvironmentId,
    environmentLabel,
    displayUrl: "",
    isRelayManaged: false,
    isEnabled,
    connectionState: isEnabled ? "connected" : "available",
    connectionError: null,
    connectionErrorTraceId: null,
  };
}

it("offers only switched-on environments, sorted by label", () => {
  expect(
    homeListFilterEnvironments([
      environment("env-studio", "Studio", true),
      environment("env-laptop", "Laptop", false),
      environment("env-desk", "Desk", true),
    ]),
  ).toEqual([
    { environmentId: "env-desk", label: "Desk", connectionState: "connected" },
    { environmentId: "env-studio", label: "Studio", connectionState: "connected" },
  ]);
});

it("offers a filter only with choices to make, and always keeps a selected one reachable", () => {
  const none = {
    environmentCount: 0,
    projectCount: 0,
    selectedEnvironmentId: null,
    selectedProjectKey: null,
  };
  const menu = {
    ...none,
    environments: [],
    projects: [],
    onEnvironmentChange: () => {},
    onProjectChange: () => {},
  };
  expect(buildHomeListFilterMenuItems(menu)).toEqual([]);
  expect(
    buildHomeListFilterMenuItems({ ...menu, selectedProjectKey: "gone" }).map((item) => item.id),
  ).toEqual(["project"]);
  expect(threadListFilterChoices(none)).toEqual({ environment: false, project: false });
  expect(threadListFilterChoices({ ...none, environmentCount: 1 })).toEqual({
    environment: true,
    project: false,
  });
  expect(threadListFilterChoices({ ...none, environmentCount: 1, projectCount: 2 })).toEqual({
    environment: true,
    project: true,
  });
  expect(
    threadListFilterChoices({
      ...none,
      selectedEnvironmentId: "env-gone" as EnvironmentId,
      selectedProjectKey: "project-gone",
    }),
  ).toEqual({ environment: true, project: true });
});
