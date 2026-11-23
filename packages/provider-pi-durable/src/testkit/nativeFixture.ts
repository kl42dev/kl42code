// @effect-diagnostics nodeBuiltinImport:off -- fixtures use the installed Pi pin and private temporary homes.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { createRegistry, type Harness, type HarnessOptions } from "@earendil-works/pi-durable";
import { ProviderInstanceId } from "@t3tools/contracts";

import type { HostLaunchInput } from "../server/hostSupervisor.ts";

type Context = Parameters<Harness["inspect"]>[0];
type Models = Exclude<HarnessOptions["models"], () => unknown>;
type Provider = NonNullable<ReturnType<Models["getProvider"]>>;
type Assistant = Awaited<ReturnType<Models["completeSimple"]>>;
type FixtureToolCall = Extract<Assistant["content"][number], { type: "toolCall" }>;
type Script = ReadonlyArray<string | FixtureToolCall[] | (() => string | Promise<string>)>;

async function importFromPin(pkg: string, entry: string): Promise<unknown> {
  const pin = import.meta.resolve("@earendil-works/pi-durable/package.json");
  const manifest = NodeModule.findPackageJSON(pkg, pin);
  if (manifest === undefined) throw new Error(`Missing Pi Durable runtime dependency: ${pkg}`);
  return import(NodeURL.pathToFileURL(NodePath.resolve(NodePath.dirname(manifest), entry)).href);
}

export async function offlineRuntime(
  script: Script,
  retry: { enabled: boolean; baseDelayMs?: number } = { enabled: false },
) {
  const [{ BACKGROUND_CONTEXT }, { createModels }, { fauxProvider, fauxAssistantMessage }] =
    (await Promise.all([
      importFromPin("@earendil-works/chord", "dist/context/index.js"),
      importFromPin("@earendil-works/pi-ai", "dist/models.js"),
      importFromPin("@earendil-works/pi-ai", "dist/providers/faux.js"),
    ])) as [
      { BACKGROUND_CONTEXT: Context },
      { createModels: () => Models & { setProvider: (provider: Provider) => void } },
      {
        fauxProvider: () => {
          provider: Provider;
          getModel: () => { id: string };
          state: { callCount: number };
          setResponses: (script: Array<Assistant | (() => Promise<Assistant>)>) => void;
        };
        fauxAssistantMessage: (
          content: string | FixtureToolCall[],
          options?: { stopReason: "toolUse" },
        ) => Assistant;
      },
    ];
  const fake = fauxProvider();
  fake.setResponses(
    script.map((step) =>
      typeof step === "function"
        ? async () => fauxAssistantMessage(await step())
        : typeof step === "string"
          ? fauxAssistantMessage(step)
          : fauxAssistantMessage(step, { stopReason: "toolUse" }),
    ),
  );
  const models = createModels();
  models.setProvider(fake.provider);
  return {
    context: BACKGROUND_CONTEXT,
    options: {
      models,
      registry: createRegistry(),
      settings: { compaction: { enabled: false }, retry },
    } satisfies HarnessOptions,
    model: { provider: fake.provider.id, modelId: fake.getModel().id },
    calls: () => fake.state.callCount,
  };
}

export const nativeFixtureInstanceId = ProviderInstanceId.make("pi-durable-fixture");

export function nativeHome() {
  const baseDir = NodeFS.mkdtempSync(NodePath.join(NodeFS.realpathSync("/tmp"), "pd-s-"));
  const stateDir = NodePath.join(baseDir, "userdata");
  NodeFS.mkdirSync(stateDir, { mode: 0o700 });
  const input: HostLaunchInput = {
    paths: { baseDir, stateDir },
    instanceId: nativeFixtureInstanceId,
    runtime: {
      pin: { id: "fixture-1", digest: "a".repeat(64) },
      piDurableVersion: "1.6.0",
      storage: { format: 2, writer: "1.6.0" },
    },
  };
  return {
    input,
    [Symbol.dispose]: () => NodeFS.rmSync(baseDir, { recursive: true, force: true }),
  };
}

export const fixtureStorageId = "01234567-89ab-4def-8123-456789abcdef";
export const fixtureInput = {
  mode: "start",
  identity: {
    deliveryId: "delivery-1",
    runId: "run-1",
    attemptId: "attempt-1",
    providerTurnId: "turn-1",
    messageId: "message-1",
  },
  text: "An offline fixture prompt.",
} as const;
