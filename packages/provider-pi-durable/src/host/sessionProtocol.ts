import type {
  PiDurableBinding,
  PiDurableFeedCursor,
  PiDurableSessionRequest,
  PiDurableSessionResult,
} from "@t3tools/contracts/piDurableHost";

import { HostError } from "../protocol/management.ts";
import { decodeFrame, type JsonlPeer } from "../protocol/peer.ts";
import { PiDurableSessionCommand as Command } from "../protocol/session.ts";
import { inspectSession, pageHistory, readUsage } from "./history.ts";
import { makeInstructionStaging } from "./instructions.ts";
import type { NativeFeed } from "./nativeState.ts";
import { makeNativeSessions, type NativeRuntime } from "./sessions.ts";

export { verifiesCurrentRunOnlyWriter } from "./sessions.ts";

type Owner = Parameters<typeof makeNativeSessions>[0];
type Subscription = {
  binding: PiDurableBinding;
  cancel: AbortController;
  release: () => Promise<void>;
};
type Guard = () => void;
const MAX_SUBSCRIPTIONS = 32;

export function makeSessionProtocol(owner: Owner, runtime: NativeRuntime) {
  const sessions = makeNativeSessions(owner, runtime);
  const { configuration } = runtime;
  const clearRevokedConfig = () => configuration?.clearIfIdle(sessions.isIdle);

  function controller(
    peer: JsonlPeer,
    {
      instanceModels,
      acknowledgeBoundStop,
      currentRunOnly = false,
    }: { instanceModels: boolean; acknowledgeBoundStop: boolean; currentRunOnly?: boolean },
  ) {
    const subscriptions = new Map<string, Subscription>();
    const instructions = makeInstructionStaging();
    const authority = new AbortController();
    let writing = Promise.resolve();

    async function unsubscribe(id: string) {
      const subscription = subscriptions.get(id);
      if (subscription === undefined) return;
      subscriptions.delete(id);
      subscription.cancel.abort();
      await subscription.release();
    }

    function close() {
      authority.abort();
      instructions.clear();
      void Promise.all([...subscriptions.keys()].map(unsubscribe)).catch(() => peer.close());
    }
    void peer.closed.then(close);

    function follow(
      id: string,
      subscription: Subscription,
      feed: NativeFeed,
      after: PiDurableFeedCursor,
    ) {
      const { binding, cancel } = subscription;
      void (async () => {
        let cursor = after;
        while (!cancel.signal.aborted) {
          const frame = await feed.read(cursor, cancel.signal);
          if (frame === undefined || cancel.signal.aborted) return;
          const turn = writing.then(() => {
            if (cancel.signal.aborted) return;
            return new Promise<void>((resolve) => {
              peer.send(
                frame === null
                  ? { kind: "resync-required", subscriptionId: id }
                  : { kind: "feed", subscriptionId: id, binding, ...frame },
                () => resolve(),
              );
            });
          });
          writing = turn.catch(() => {});
          await turn;
          if (frame === null) return;
          cursor = frame.cursor;
        }
      })()
        .finally(async () => {
          if (subscriptions.get(id) === subscription) await unsubscribe(id);
        })
        .catch(() => peer.close());
    }

    async function dispatch(
      request: PiDurableSessionRequest,
      guard: Guard,
      admission: "open" | "existing-work-only",
    ) {
      const command = decodeFrame(Command, request);
      let start: (() => void) | undefined;
      let startAbort: (() => void) | undefined;
      let pendingSubscriptionId: string | undefined;
      function protectedSteerGuard() {
        if (!currentRunOnly) throw new HostError({ code: "unsupported-operation" });
        guard();
        if (authority.signal.aborted) throw new HostError({ code: "stale-controller" });
      }
      try {
        const result = await run();
        guard();
        peer.send({ kind: "session-reply", id: request.id, result });
        start?.();
      } catch (cause) {
        if (pendingSubscriptionId !== undefined) await unsubscribe(pendingSubscriptionId);
        throw cause;
      } finally {
        startAbort?.();
      }

      async function run(): Promise<PiDurableSessionResult> {
        const assertAdmission = () => {
          if (admission !== "open") throw new HostError({ code: "replacement-blocked" });
        };
        const authorizeModel = (revision: string | undefined) => {
          if (configuration !== undefined && !instanceModels) {
            throw new HostError({ code: "unsupported-operation" });
          }
          configuration?.authorize(revision);
        };
        switch (command.method) {
          case "set-model-config":
            assertAdmission();
            if (configuration === undefined || !instanceModels) {
              throw new HostError({ code: "unsupported-operation" });
            }
            return {
              method: command.method,
              revision: await configuration.sync(command.body.config, sessions.isIdle, guard),
            };
          case "create":
            assertAdmission();
            return {
              method: command.method,
              ...(await sessions.create(
                command.body.storageId,
                guard,
                command.body.execution,
                command.body.creationId,
              )),
            };
          case "open":
            return {
              method: command.method,
              ...(await sessions.open(command.body.binding, guard, command.body.execution)),
            };
          case "release":
            instructions.release(command.body.binding);
            for (const [id, { binding }] of subscriptions) {
              if (
                binding.storageId === command.body.binding.storageId &&
                binding.conversationId === command.body.binding.conversationId
              )
                await unsubscribe(id);
            }
            await sessions.release(command.body.binding, guard);
            return { method: command.method };
          case "configure":
            assertAdmission();
            authorizeModel(command.body.modelRevision);
            await sessions.configure(command.body.binding, command.body.model, guard);
            return { method: command.method };
          case "set-execution-policy":
            await sessions.updatePolicy(command.body.binding, command.body.policy, guard);
            return { method: command.method };
          case "stage-instructions":
            assertAdmission();
            instructions.add(command.body);
            return { method: command.method };
          case "set-thread-capabilities": {
            const { binding, capabilities } = command.body;
            await sessions.withApprovals(
              binding,
              (approvals, session) =>
                approvals.setCapabilities(session, capabilities, authority.signal, guard),
              guard,
            );
            return { method: command.method };
          }
          case "pending-approvals":
            return {
              method: command.method,
              ...(await sessions.withApprovals(
                command.body.binding,
                (approvals, session) => approvals.pending(session),
                guard,
              )),
            };
          case "resolve-approval": {
            const { approval, decision } = command.body;
            return {
              method: command.method,
              state: await sessions.withApprovals(
                approval.binding,
                (approvals, session) => approvals.resolve(session, approval, decision, guard),
                guard,
              ),
            };
          }
          case "lookup-decision": {
            const { wait, decision } = command.body;
            return {
              method: command.method,
              outcome: await sessions.withApprovals(
                wait.binding,
                (approvals, session) => approvals.lookupDecision(session, wait, decision, guard),
                guard,
              ),
            };
          }
          case "deliver-decision": {
            const { wait, decision, authorityGeneration } = command.body;
            if (authorityGeneration !== request.generation)
              throw new HostError({ code: "stale-controller" });
            return {
              method: command.method,
              outcome: await sessions.withApprovals(
                wait.binding,
                (approvals, session, paused) =>
                  approvals.deliverDecision(session, wait, decision, guard, paused),
                guard,
              ),
            };
          }
          case "submit":
          case "submit-linked-start": {
            const {
              binding,
              input,
              modelRevision,
              policy,
              instructionRevision,
              attachedMessageDigest,
            } = command.body;
            const steerSeal =
              command.method === "submit-linked-start" ? command.body.steerSeal : undefined;
            const receipt = await sessions.submit(
              binding,
              input,
              steerSeal === undefined ? guard : protectedSteerGuard,
              admission,
              () => authorizeModel(modelRevision),
              policy,
              instructions.get(binding, instructionRevision),
              attachedMessageDigest,
              steerSeal,
            );
            if (input.mode === "start" && instructionRevision !== undefined) {
              instructions.release(binding, instructionRevision);
            }
            return { method: command.method, receipt };
          }
          case "lookup-admission":
            return {
              method: command.method,
              receipt:
                (await sessions.lookupAdmission(
                  command.body.binding,
                  command.body.deliveryId,
                  command.body.fingerprint,
                  guard,
                )) ?? null,
            };
          case "submit-protected-steer": {
            const { binding, steer, modelRevision, policy } = command.body;
            return {
              method: command.method,
              proof: await sessions.submitProtectedSteer(
                binding,
                steer,
                protectedSteerGuard,
                admission,
                () => authorizeModel(modelRevision),
                policy,
              ),
            };
          }
          case "lookup-protected-steer": {
            const { binding, deliveryId, fingerprint } = command.body;
            return {
              method: command.method,
              proof: await sessions.lookupProtectedSteer(
                binding,
                { deliveryId, fingerprint },
                protectedSteerGuard,
              ),
            };
          }
          case "lookup-maintenance":
            return {
              method: command.method,
              receipt: await sessions.lookupMaintenance(
                command.body.binding,
                command.body.deliveryId,
                command.body.fingerprint,
                guard,
              ),
            };
          case "abort": {
            const { binding, background, deliveryId } = command.body;
            if (deliveryId !== undefined) {
              const abort = await sessions.prepareBoundAbort(
                binding,
                deliveryId,
                background ?? false,
                guard,
              );
              if (abort === undefined) return { method: command.method, confirmed: false };
              if (acknowledgeBoundStop) startAbort = abort.start;
              else {
                abort.start();
                await abort.finished;
              }
              return { method: command.method, confirmed: true };
            }
            await sessions.abort(binding, background, guard);
            return { method: command.method };
          }
          case "compact":
            if (command.body.maintenance !== undefined) {
              return {
                method: command.method,
                ...(await sessions.admitCompaction(
                  command.body.binding,
                  command.body.maintenance,
                  guard,
                  admission,
                  () => authorizeModel(command.body.modelRevision),
                  command.body.policy,
                )),
              };
            }
            assertAdmission();
            authorizeModel(command.body.modelRevision);
            return {
              method: command.method,
              taskId: await sessions.compact(
                command.body.binding,
                command.body.instructions,
                guard,
                command.body.policy,
              ),
            };
          case "resume":
            if (configuration !== undefined) throw new HostError({ code: "unsupported-operation" });
            return {
              method: command.method,
              resumed: await sessions.resume(command.body.binding, guard),
            };
          case "inspect":
            return {
              method: command.method,
              inspection: await sessions.withSession(
                command.body.binding,
                (session) => inspectSession(session, command.body.taskId, command.body.scope),
                guard,
              ),
            };
          case "usage":
            return {
              method: command.method,
              usage: await sessions.withSession(
                command.body.binding,
                (session) => readUsage(session, command.body.scope ?? "conversation"),
                guard,
              ),
            };
          case "history":
            return {
              method: command.method,
              page: await sessions.withSession(
                command.body.binding,
                (session) => pageHistory(session, command.body.query),
                guard,
              ),
            };
          case "stage-tool-image":
            return {
              method: command.method,
              attachment: await sessions.stageToolImage(
                command.body.binding,
                command.body.entryId,
                command.body.imageIndex,
                command.body.attachmentId,
                guard,
              ),
            };
          case "subscribe": {
            const { binding, subscriptionId, cursor } = command.body;
            if (subscriptions.has(subscriptionId) || subscriptions.size >= MAX_SUBSCRIPTIONS) {
              throw new HostError({ code: "session-busy" });
            }
            const { feed, release } = await sessions.observe(binding, guard);
            const subscription = { binding, cancel: new AbortController(), release };
            subscriptions.set(subscriptionId, subscription);
            pendingSubscriptionId = subscriptionId;
            const subscribed = feed.subscribe(cursor);
            if (subscribed.status === "resync-required") {
              await unsubscribe(subscriptionId);
            } else {
              start = () => follow(subscriptionId, subscription, feed, subscribed.cursor);
            }
            return { method: command.method, ...subscribed };
          }
          case "unsubscribe":
            await unsubscribe(command.body.subscriptionId);
            return { method: command.method };
        }
      }
    }

    return { dispatch, close, revokeAuthority: () => authority.abort() };
  }

  return {
    work: sessions,
    controller,
    onIdle() {
      void clearRevokedConfig()?.catch(() => {});
    },
    async clearConfiguration() {
      configuration?.invalidate();
      await clearRevokedConfig();
    },
  };
}

export type SessionProtocol = ReturnType<typeof makeSessionProtocol>;
