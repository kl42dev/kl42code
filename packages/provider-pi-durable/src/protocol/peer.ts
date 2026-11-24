// @effect-diagnostics nodeBuiltinImport:off -- the private host transport is a Node Unix socket.
import type * as NodeNet from "node:net";
import * as Schema from "effect/Schema";

import { hasErrno } from "../paths.ts";
import { encodeFrame, makeJsonlFramer, MAX_FRAME_BYTES } from "./jsonl.ts";
import { HostError, isHostError } from "./management.ts";

const MAX_QUEUED_FRAMES = 32;
const MAX_QUEUED_BYTES = 2 * (MAX_FRAME_BYTES + 1);
export const MANAGEMENT_TIMEOUT_MS = 4000;

export function decodeFrame<S extends Schema.ConstraintDecoder<unknown>>(
  schema: S,
  value: unknown,
): S["Type"] {
  try {
    return Schema.decodeUnknownSync(schema)(value);
  } catch {
    throw new HostError({ code: "invalid-frame" });
  }
}

export function makeJsonlPeer(
  socket: NodeNet.Socket,
  receiveUnsolicited?: (value: unknown) => boolean,
) {
  const queued: Array<{ value: unknown; bytes: number }> = [];
  let queuedBytes = 0;
  let failure: HostError | undefined;
  let pending: ((error: HostError | undefined, value?: unknown) => void) | undefined;

  const fail = (error: HostError) => {
    failure ??= error;
    pending?.(failure);
    socket.destroy();
  };

  const receive = makeJsonlFramer((value, bytes) => {
    if (receiveUnsolicited?.(value)) return;
    if (pending !== undefined) {
      pending(undefined, value);
      return;
    }
    if (queued.length >= MAX_QUEUED_FRAMES || queuedBytes + bytes > MAX_QUEUED_BYTES) {
      throw new HostError({ code: "frame-limit" });
    }
    queued.push({ value, bytes });
    queuedBytes += bytes;
  });
  socket.on("data", (chunk: Buffer) => {
    try {
      receive(chunk);
    } catch (cause) {
      fail(isHostError(cause) ? cause : new HostError({ code: "invalid-frame" }));
    }
  });
  socket.on("error", (cause) =>
    fail(
      new HostError({
        code:
          hasErrno(cause, "ENOENT") || hasErrno(cause, "ECONNREFUSED") ? "unreachable" : "closed",
      }),
    ),
  );
  const closed = new Promise<void>((resolve) => {
    socket.once("close", () => {
      failure ??= new HostError({ code: "closed" });
      pending?.(failure);
      resolve();
    });
  });

  return {
    send(value: unknown, flushed?: () => void) {
      if (failure !== undefined) throw failure;
      const frame = encodeFrame(value);
      if (socket.writableLength + frame.length > MAX_QUEUED_BYTES) {
        const error = new HostError({ code: "frame-limit" });
        fail(error);
        throw error;
      }
      socket.write(frame, flushed);
    },
    read(signal?: AbortSignal): Promise<unknown> {
      if (signal?.aborted) return Promise.reject(new HostError({ code: "timeout" }));
      const frame = queued.shift();
      if (frame !== undefined) {
        queuedBytes -= frame.bytes;
        return Promise.resolve(frame.value);
      }
      if (failure !== undefined) return Promise.reject(failure);
      if (pending !== undefined) return Promise.reject(new HostError({ code: "starting-or-busy" }));
      return new Promise((resolve, reject) => {
        const abort = () => fail(new HostError({ code: "timeout" }));
        pending = (error, value) => {
          signal?.removeEventListener("abort", abort);
          pending = undefined;
          if (error !== undefined) reject(error);
          else resolve(value);
        };
        signal?.addEventListener("abort", abort, { once: true });
      });
    },
    close: () => socket.destroy(),
    flushAndClose: () => socket.destroySoon(),
    closed,
  };
}

export type JsonlPeer = ReturnType<typeof makeJsonlPeer>;
