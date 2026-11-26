// @effect-diagnostics nodeBuiltinImport:off -- transport correlation IDs are local to this peer.
import * as NodeCrypto from "node:crypto";
import type { ProviderInstanceId } from "@t3tools/contracts";
import type {
  PiDurableAgreement,
  PiDurableFeedFrame,
  PiDurableSessionCommand,
  PiDurableSessionResult,
} from "@t3tools/contracts/piDurableHost";

import { HostError } from "../protocol/management.ts";
import { ADMISSION_FINGERPRINTS_FEATURE, TURN_DELIVERY_FEATURE } from "../protocol/session.ts";
import type { HostController } from "./hostSupervisor.ts";

type SessionReply<M extends PiDurableSessionCommand["method"]> = Extract<
  PiDurableSessionResult,
  { method: M }
>;

/** @public */
export interface PiDurablePeer {
  readonly instanceId: ProviderInstanceId;
  readonly agreement: PiDurableAgreement;
  readonly epoch: string;
  readonly generation?: number;
  readonly closed: Promise<void>;
  readonly isClosed: () => boolean;
  readonly onFeed: (listener: (frame: PiDurableFeedFrame) => void) => () => void;
  readonly request: <C extends PiDurableSessionCommand>(
    command: C,
  ) => Promise<SessionReply<C["method"]>>;
}

/** Multiplex logical sessions without interleaving the controller's correlated exchanges. */
export function makePiDurableHostPeer(controller: HostController): PiDurablePeer {
  const { data } = controller.agreement;
  if (
    data.state !== "compatible" ||
    !data.version.features.includes(TURN_DELIVERY_FEATURE) ||
    !data.version.features.includes(ADMISSION_FINGERPRINTS_FEATURE)
  ) {
    controller.close();
    throw new HostError({ code: "incompatible-data" });
  }
  let tail = Promise.resolve();
  let closed = false;
  void controller.closed.then(() => {
    closed = true;
  });
  return {
    instanceId: controller.instanceId,
    agreement: controller.agreement,
    epoch: controller.epoch,
    generation: controller.generation,
    closed: controller.closed,
    isClosed: () => closed,
    onFeed: controller.onFeed,
    request<C extends PiDurableSessionCommand>(command: C) {
      const operation = tail.then(async (): Promise<SessionReply<C["method"]>> => {
        const reply = await controller.request({
          kind: "session",
          id: NodeCrypto.randomUUID(),
          generation: controller.generation,
          ...command,
        });
        if (reply.kind !== "session-reply" || reply.result.method !== command.method) {
          throw new HostError({ code: "invalid-frame" });
        }
        return reply.result as SessionReply<C["method"]>;
      });
      tail = operation.then(
        () => {},
        () => {},
      );
      return operation;
    },
  };
}
