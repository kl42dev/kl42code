import { HostError } from "./management.ts";

export const MAX_FRAME_BYTES = 64 * 1024;

export function encodeFrame(value: unknown): Buffer {
  const json = JSON.stringify(value);
  if (json === undefined) throw new HostError({ code: "invalid-frame" });
  if (Buffer.byteLength(json) > MAX_FRAME_BYTES) throw new HostError({ code: "frame-limit" });
  return Buffer.from(`${json}\n`);
}

export function makeJsonlFramer(receive: (value: unknown, bytes: number) => void) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let partial = Buffer.alloc(0);
  return (chunk: Buffer) => {
    let from = 0;
    while (from < chunk.length) {
      const newline = chunk.indexOf(0x0a, from);
      const end = newline === -1 ? chunk.length : newline;
      if (partial.length + end - from > MAX_FRAME_BYTES)
        throw new HostError({ code: "frame-limit" });
      const fragment = chunk.subarray(from, end);
      const line = partial.length === 0 ? fragment : Buffer.concat([partial, fragment]);
      if (newline === -1) {
        // Do not retain the backing allocation of the incoming socket chunk.
        partial = Buffer.from(line);
        return;
      }
      partial = Buffer.alloc(0);
      let value: unknown;
      try {
        value = JSON.parse(decoder.decode(line));
      } catch {
        throw new HostError({ code: "invalid-frame" });
      }
      receive(value, line.length);
      from = end + 1;
    }
  };
}
