// @effect-diagnostics-next-line nodeBuiltinImport:off -- pg needs a Node duplex for its in-process Postgres transport.
import * as NodeStream from "node:stream";

import type { PGlite } from "@electric-sql/pglite";

/** Real Postgres semantics in-process: @effect/sql-pg speaks the wire protocol to PGlite. */
export const pgliteStream = (pg: PGlite) => () => {
  let pending = new Uint8Array(0);
  let started = false;
  let queue = Promise.resolve();
  const duplex = new NodeStream.Duplex({
    read() {},
    write(chunk: Buffer, _encoding, callback) {
      const next = new Uint8Array(pending.length + chunk.length);
      next.set(pending);
      next.set(chunk, pending.length);
      pending = next;
      for (;;) {
        // The startup packet has no type byte; every later message does.
        const header = started ? 5 : 4;
        if (pending.length < header) break;
        const view = new DataView(pending.buffer, pending.byteOffset);
        const length = started ? view.getInt32(1) + 1 : view.getInt32(0);
        if (pending.length < length) break;
        const message = pending.slice(0, length);
        pending = pending.slice(length);
        started = true;
        queue = queue.then(async () => {
          const reply = await pg.execProtocolRaw(message, { syncToFs: false });
          if (reply.length > 0) duplex.push(Buffer.from(reply));
        });
      }
      callback();
    },
  });
  queueMicrotask(() => duplex.emit("connect"));
  return duplex;
};
