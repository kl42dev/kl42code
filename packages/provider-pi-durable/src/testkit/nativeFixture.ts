// @effect-diagnostics nodeBuiltinImport:off -- fixtures use the installed Pi pin and private temporary homes.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { createRegistry, type Harness, type HarnessOptions } from "@earendil-works/pi-durable";
import { ProviderInstanceId } from "@t3tools/contracts";
import type { PiDurableHostRecord } from "@t3tools/contracts/piDurableHost";

import { importFromPin } from "../host/pinnedPackage.ts";
import { createStorageRoot, HOST_SOCKET_NAME, resolveHostPaths } from "../paths.ts";
import { V1_OFFER } from "../protocol/management.ts";
import type { HostLaunchInput } from "../server/hostSupervisor.ts";

type Context = Parameters<Harness["inspect"]>[0];
type Models = Exclude<HarnessOptions["models"], () => unknown>;
type Provider = NonNullable<ReturnType<Models["getProvider"]>>;
type Assistant = Awaited<ReturnType<Models["completeSimple"]>>;
type Transcript = Parameters<Provider["streamSimple"]>[1];
type Block = Assistant["content"][number];
interface ScriptHelpers {
  reply(content: string | Block | Block[]): Assistant;
  call(name: string, args: Record<string, unknown>): Block;
}
type Step = (
  context: Transcript,
  helpers: ScriptHelpers,
) => string | Assistant | Promise<string | Assistant>;
type ToolCall = Extract<Block, { type: "toolCall" }>;
type Script = ReadonlyArray<string | Step | ToolCall[]>;

export async function offlineRuntime(
  script: Script,
  retry: { enabled: boolean; baseDelayMs?: number } = { enabled: false },
) {
  const [
    { BACKGROUND_CONTEXT },
    { createModels },
    { fauxProvider, fauxAssistantMessage, fauxToolCall },
  ] = (await Promise.all([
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
        setResponses: (
          script: Array<Assistant | ((context: Transcript) => Promise<Assistant>)>,
        ) => void;
      };
      fauxAssistantMessage: (
        content: Parameters<ScriptHelpers["reply"]>[0],
        options?: { stopReason: "toolUse" },
      ) => Assistant;
      fauxToolCall: ScriptHelpers["call"];
    },
  ];
  const fake = fauxProvider();
  fake.setResponses(
    script.map((step) => {
      if (typeof step === "string") return fauxAssistantMessage(step);
      if (typeof step !== "function") return fauxAssistantMessage(step, { stopReason: "toolUse" });
      return async (context) => {
        const result = await step(context, {
          reply(content) {
            const blocks = Array.isArray(content) ? content : [content];
            const callsTool = blocks.some(
              (block) => typeof block !== "string" && block.type === "toolCall",
            );
            return fauxAssistantMessage(content, callsTool ? { stopReason: "toolUse" } : undefined);
          },
          call: fauxToolCall,
        });
        return typeof result === "string" ? fauxAssistantMessage(result) : result;
      };
    }),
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

export function nativeStorageOwner(input: HostLaunchInput) {
  const paths = resolveHostPaths(input.paths, input.instanceId);
  createStorageRoot(paths);
  const record = {
    version: 1,
    instanceId: input.instanceId,
    storageRoot: paths.storageRoot,
    pid: process.pid,
    processStart: "fixture-native-storage",
    socket: HOST_SOCKET_NAME,
    epoch: "00000000-0000-4000-8000-000000000001",
    runtime: input.runtime,
    offer: V1_OFFER,
  } satisfies PiDurableHostRecord;
  return { paths, record };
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
