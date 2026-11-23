import { expect, it } from "@effect/vitest";
import { ProviderTurnId } from "@t3tools/contracts";
import type {
  PiDurableFeedFrame,
  PiDurableSessionCommand,
  PiDurableSessionResult,
} from "@t3tools/contracts/piDurableHost";
import * as Effect from "effect/Effect";

import { NATIVE_SESSION_OFFER } from "../protocol/session.ts";
import { openFixtureSession } from "../testkit/adapterFixture.ts";
import { nativeFixtureInstanceId } from "../testkit/nativeFixture.ts";
import type { PiDurablePeer } from "./hostPeer.ts";
import { nativeBindingId } from "./nativeIds.ts";

const epoch = "00000000-0000-4000-8000-000000000001";

function fixture() {
  const commands: PiDurableSessionCommand[] = [];
  const listeners = new Set<(frame: PiDurableFeedFrame) => void>();
  const idle = { scheduling: "running", tasks: [], submissions: [], truncated: false } as const;

  function execute(command: PiDurableSessionCommand): PiDurableSessionResult {
    switch (command.method) {
      case "create": {
        const binding = { storageId: command.body.storageId, conversationId: 1 };
        return { method: "create", binding, nativeThreadId: nativeBindingId(binding) };
      }
      case "open": {
        const { binding } = command.body;
        return { method: "open", binding, nativeThreadId: nativeBindingId(binding) };
      }
      case "inspect":
        return { method: "inspect", inspection: idle };
      case "release":
        return { method: "release" };
      default:
        throw new Error(`Unexpected fixture command ${command.method}`);
    }
  }

  const peer: PiDurablePeer = {
    instanceId: nativeFixtureInstanceId,
    epoch,
    agreement: {
      management: 1,
      data: { state: "compatible", version: NATIVE_SESSION_OFFER.data[0]! },
    },
    closed: new Promise<void>(() => {}),
    isClosed: () => false,
    onFeed(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async request(command) {
      commands.push(command);
      return execute(command) as never;
    },
  };
  return { connect: () => Effect.succeed(peer), commands };
}

it.effect("rejects a start without a delivery ID and ignores controls for stale turns", () =>
  Effect.gen(function* () {
    const { connect, commands } = fixture();
    const { runtime, input, turn } = yield* openFixtureSession(connect);
    const providerThread = yield* runtime.ensureThread(input);
    const { deliveryRequestId, ...missingDelivery } = turn(providerThread);
    expect(deliveryRequestId).toBeDefined();
    expect(yield* Effect.flip(runtime.startTurn(missingDelivery))).toMatchObject({
      _tag: "ProviderAdapterTurnStartError",
      cause: { code: "unsupported-operation" },
    });

    const providerTurnId = ProviderTurnId.make("stale");
    expect(
      yield* Effect.flip(runtime.steerTurn({ ...missingDelivery, providerTurnId })),
    ).toMatchObject({ _tag: "ProviderAdapterSteerDeclinedError" });
    yield* runtime.interruptTurn({ providerThread, providerTurnId });
    expect(
      yield* runtime.forceStopTurn!({
        providerThread,
        runId: missingDelivery.runId,
        attemptId: missingDelivery.attemptId,
      }),
    ).toBe(false);
    expect(commands.map(({ method }) => method)).toEqual(["create", "inspect"]);
  }),
);
