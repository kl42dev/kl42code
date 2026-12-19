import { describe, expect, it } from "vite-plus/test";

import { bytesToBase64 } from "./base64";

describe("bytesToBase64", () => {
  it("encodes across chunk boundaries like a single pass", () => {
    const bytes = Uint8Array.from({ length: 0x8000 * 2 + 5 }, (_, index) => (index * 31) % 256);
    expect(bytesToBase64(bytes)).toBe(Buffer.from(bytes).toString("base64"));
    expect(bytesToBase64(new Uint8Array())).toBe("");
  });
});
