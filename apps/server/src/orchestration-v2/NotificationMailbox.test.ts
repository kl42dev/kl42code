import {
  defaultInstanceIdForDriver,
  MODEL_GATEWAY_DRIVER,
  ProjectId,
  type ProviderInstanceConfig,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { BUILT_IN_DRIVERS } from "../provider/builtInDrivers.ts";
import { matchesProviderContinuationDriver } from "./NotificationMailbox.ts";

describe("matchesProviderContinuationDriver", () => {
  const instanceId = ProviderInstanceId.make("workspace-provider");
  const codex = ProviderDriverKind.make("codex");
  const projectId = ProjectId.make("project:continuation");
  const anotherProjectId = ProjectId.make("project:other");
  const projectOptIn = (id: ProviderInstanceId) => ({
    [projectId]: { providerInstances: { [id]: { enabled: true } } },
  });

  it.each(BUILT_IN_DRIVERS.map(({ driverKind, metadata }) => [driverKind, metadata] as const))(
    "resolves explicit settings and missing defaults for %s",
    (driver, metadata) => {
      const other = driver === codex ? ProviderDriverKind.make("claudeAgent") : codex;
      const configured = (entry: ProviderInstanceConfig) => ({
        providerInstances: { [instanceId]: entry },
        projectSettingsOverrides: {},
      });
      const enabled = configured({ driver, enabled: true });
      expect(matchesProviderContinuationDriver(enabled, instanceId, driver, undefined)).toBe(true);
      expect(matchesProviderContinuationDriver(enabled, instanceId, other, undefined)).toBe(false);
      expect(matchesProviderContinuationDriver(enabled, instanceId, other, other)).toBe(false);
      expect(matchesProviderContinuationDriver(enabled, instanceId, driver, other)).toBe(false);
      const disabledEntries = [
        { driver, enabled: false },
        { driver, enabled: true, config: { enabled: false } },
      ];
      for (const entry of disabledEntries) {
        expect(
          matchesProviderContinuationDriver(configured(entry), instanceId, driver, undefined),
        ).toBe(false);
      }
      const empty = { providerInstances: {}, projectSettingsOverrides: {} };
      expect(matchesProviderContinuationDriver(empty, instanceId, driver, undefined)).toBe(false);
      expect(
        matchesProviderContinuationDriver(
          empty,
          defaultInstanceIdForDriver(driver),
          driver,
          undefined,
        ),
      ).toBe(driver === "codex" || driver === "claudeAgent");
      expect(
        matchesProviderContinuationDriver(
          empty,
          defaultInstanceIdForDriver(other),
          driver,
          undefined,
        ),
      ).toBe(false);
      expect(
        matchesProviderContinuationDriver(empty, defaultInstanceIdForDriver(other), driver, driver),
      ).toBe(false);

      for (const entry of disabledEntries) {
        const optedIn = {
          ...configured(entry),
          projectSettingsOverrides: projectOptIn(instanceId),
        };
        expect(
          matchesProviderContinuationDriver(optedIn, instanceId, driver, undefined, projectId),
        ).toBe(driver !== "piDurable");
        expect(
          matchesProviderContinuationDriver(optedIn, instanceId, other, undefined, projectId),
        ).toBe(false);
        expect(
          matchesProviderContinuationDriver(
            optedIn,
            instanceId,
            driver,
            undefined,
            anotherProjectId,
          ),
        ).toBe(false);
      }
      const defaultId = defaultInstanceIdForDriver(driver);
      const optedInDefault = { ...empty, projectSettingsOverrides: projectOptIn(defaultId) };
      expect(
        matchesProviderContinuationDriver(optedInDefault, defaultId, driver, undefined, projectId),
      ).toBe(metadata.hasDefaultInstance !== false);
      expect(
        matchesProviderContinuationDriver(optedInDefault, defaultId, other, undefined, projectId),
      ).toBe(false);
      expect(
        matchesProviderContinuationDriver(
          { ...empty, projectSettingsOverrides: projectOptIn(instanceId) },
          instanceId,
          driver,
          undefined,
          projectId,
        ),
      ).toBe(false);
    },
  );

  it.each(["codex", "claudeAgent"] as const)(
    "routes the model gateway as its %s harness",
    (harness) => {
      const driver = ProviderDriverKind.make(harness);
      const id = ProviderInstanceId.make("model-gateway-test");
      const other = driver === codex ? ProviderDriverKind.make("claudeAgent") : codex;
      const entry = {
        driver: MODEL_GATEWAY_DRIVER,
        displayName: "Gateway",
        enabled: true,
        config: { version: 1, harness, preset: "kimi" },
      };
      const settings = {
        providerInstances: { [id]: entry, [instanceId]: entry },
        projectSettingsOverrides: {},
      };
      expect(matchesProviderContinuationDriver(settings, id, driver, undefined)).toBe(true);
      expect(matchesProviderContinuationDriver(settings, id, other, other)).toBe(false);
      expect(matchesProviderContinuationDriver(settings, id, MODEL_GATEWAY_DRIVER, undefined)).toBe(
        false,
      );
      expect(matchesProviderContinuationDriver(settings, instanceId, driver, undefined)).toBe(
        false,
      );
      for (const invalid of [
        { ...entry, enabled: false },
        { ...entry, config: { ...entry.config, version: 0 } },
      ]) {
        expect(
          matchesProviderContinuationDriver(
            { providerInstances: { [id]: invalid }, projectSettingsOverrides: {} },
            id,
            driver,
            undefined,
          ),
        ).toBe(false);
        expect(
          matchesProviderContinuationDriver(
            {
              providerInstances: { [id]: invalid },
              projectSettingsOverrides: projectOptIn(id),
            },
            id,
            driver,
            undefined,
            projectId,
          ),
        ).toBe(false);
      }
    },
  );
});
