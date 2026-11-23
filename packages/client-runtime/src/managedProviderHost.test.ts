import {
  ExecutionEnvironmentCapabilities,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";
import {
  canConfigurePiDurable,
  canRemoveManagedProvider,
  showsPiDurableInstance,
} from "./managedProviderHost.ts";

const decodeCapabilities = Schema.decodeUnknownSync(ExecutionEnvironmentCapabilities);

it("hides Pi Durable on older servers and keeps an existing host manageable with development disabled", () => {
  const capabilities = decodeCapabilities({});
  const provider = {
    instanceId: ProviderInstanceId.make("durable-fixture"),
    driver: ProviderDriverKind.make("piDurable"),
    enabled: false,
    installed: false,
    version: null,
    status: "disabled",
    auth: { status: "unknown" },
    checkedAt: "2026-11-23T00:00:00Z",
    models: [],
    slashCommands: [],
    skills: [],
  } satisfies ServerProvider;
  expect(canConfigurePiDurable(capabilities, undefined)).toBe(false);
  expect(showsPiDurableInstance(false, provider)).toBe(false);
  const host = {
    phase: "running",
    activeCount: 1,
    parkedCount: 0,
    epoch: "94184713-3664-4f01-8889-a4576eb7acd1",
  } as const;
  expect(showsPiDurableInstance(false, { ...provider, managedHost: host })).toBe(true);
  expect(canRemoveManagedProvider({ ...provider, managedHost: host })).toBe(false);
  expect(
    canRemoveManagedProvider({
      ...provider,
      managedHost: {
        phase: "stopped",
        activeCount: 0,
        parkedCount: 0,
      },
    }),
  ).toBe(true);
});
