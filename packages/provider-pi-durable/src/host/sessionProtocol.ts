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
import type { NativeFeed } from "./nativeState.ts";
import { makeNativeSessions, type NativeRuntime } from "./sessions.ts";

type Owner = Parameters<typeof makeNativeSessions>[0];
type Subscription = { binding: PiDurableBinding; cancel: AbortController };
type Guard = () => void;
const MAX_SUBSCRIPTIONS = 32;

export function makeSessionProtocol(owner: Owner, runtime: NativeRuntime) {
  const sessions = makeNativeSessions(owner, runtime);

  function controller(peer: JsonlPeer) {
    const subscriptions = new Map<string, Subscription>();
    let writing = Promise.resolve();

    function unsubscribe(id: string) {
      const subscription = subscriptions.get(id);
      subscriptions.delete(id);
      subscription?.cancel.abort();
    }

    function close() {
      for (const id of subscriptions.keys()) unsubscribe(id);
    }
    void peer.closed.then(close);

    function follow(
      id: string,
      binding: PiDurableBinding,
      feed: NativeFeed,
      after: PiDurableFeedCursor,
    ) {
      const cancel = new AbortController();
      subscriptions.set(id, { binding, cancel });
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
        .catch(() => peer.close())
        .finally(() => {
          if (subscriptions.get(id)?.cancel === cancel) unsubscribe(id);
        });
    }

    async function dispatch(
      request: PiDurableSessionRequest,
      guard: Guard,
      admission: "open" | "existing-work-only",
    ) {
      const command = decodeFrame(Command, request);
      let start: (() => void) | undefined;
      const result = await run();
      guard();
      peer.send({ kind: "session-reply", id: request.id, result });
      start?.();

      async function run(): Promise<PiDurableSessionResult> {
        const assertAdmission = () => {
          if (admission !== "open") throw new HostError({ code: "replacement-blocked" });
        };
        switch (command.method) {
          case "create":
            assertAdmission();
            return {
              method: command.method,
              ...(await sessions.create(command.body.storageId, guard)),
            };
          case "open":
            return {
              method: command.method,
              ...(await sessions.open(command.body.binding, guard)),
            };
          case "release":
            for (const [id, { binding }] of subscriptions) {
              if (
                binding.storageId === command.body.binding.storageId &&
                binding.conversationId === command.body.binding.conversationId
              )
                unsubscribe(id);
            }
            await sessions.release(command.body.binding, guard);
            return { method: command.method };
          case "configure":
            assertAdmission();
            await sessions.configure(command.body.binding, command.body.model, guard);
            return { method: command.method };
          case "submit":
            return {
              method: command.method,
              receipt: await sessions.submit(
                command.body.binding,
                command.body.input,
                guard,
                admission,
              ),
            };
          case "lookup-admission":
            return {
              method: command.method,
              receipt:
                (await sessions.lookupAdmission(
                  command.body.binding,
                  command.body.deliveryId,
                  guard,
                )) ?? null,
            };
          case "abort":
            await sessions.abort(command.body.binding, command.body.background, guard);
            return { method: command.method };
          case "compact":
            assertAdmission();
            return {
              method: command.method,
              taskId: await sessions.compact(
                command.body.binding,
                command.body.instructions,
                guard,
              ),
            };
          case "resume":
            return {
              method: command.method,
              resumed: await sessions.resume(command.body.binding, guard),
            };
          case "inspect":
            return {
              method: command.method,
              inspection: await sessions.withSession(command.body.binding, inspectSession, guard),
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
          case "subscribe": {
            const { binding, subscriptionId, cursor } = command.body;
            if (subscriptions.has(subscriptionId) || subscriptions.size >= MAX_SUBSCRIPTIONS) {
              throw new HostError({ code: "session-busy" });
            }
            const feed = await sessions.observe(binding, guard);
            const subscribed = feed.subscribe(cursor);
            if (subscribed.status !== "resync-required") {
              start = () => follow(subscriptionId, binding, feed, subscribed.cursor);
            }
            return { method: command.method, ...subscribed };
          }
          case "unsubscribe":
            unsubscribe(command.body.subscriptionId);
            return { method: command.method };
        }
      }
    }

    return { dispatch, close };
  }

  return { work: sessions, controller };
}

export type SessionProtocol = ReturnType<typeof makeSessionProtocol>;
