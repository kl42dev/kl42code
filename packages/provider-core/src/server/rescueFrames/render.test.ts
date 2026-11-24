import { TurnItemId } from "@t3tools/contracts";
import { renderRescueFrames } from "@t3tools/provider-core/server/rescueFrames";
import { PNG } from "pngjs";
import { describe, expect, it, vi } from "vite-plus/test";

function record(id: string, text: string) {
  return { itemId: TurnItemId.make(id), text };
}

function rendered(result: Awaited<ReturnType<typeof renderRescueFrames>>) {
  if (result.status !== "rendered") throw new Error(`Expected frames, got ${result.reason}`);
  return result;
}

function decodeFrame(png: Buffer | undefined) {
  if (png === undefined) throw new Error("Missing PNG frame");
  return PNG.sync.read(png);
}

async function sha256(bytes: Uint8Array<ArrayBuffer>) {
  return Buffer.from(await crypto.subtle.digest("SHA-256", bytes)).toString("hex");
}

function pixel(image: PNG, x: number, y: number) {
  const offset = (y * image.width + x) * 4;
  return [...image.data.subarray(offset, offset + 4)];
}

function cellBitmap(image: PNG, column: number, row: number) {
  const masks = Buffer.alloc(13);
  for (let y = 0; y < 13; y += 1) {
    let mask = 0;
    for (let x = 0; x < 8; x += 1) {
      const offset = ((row * 16 + y) * image.width + column * 11 + x) * 4;
      if (image.data[offset] === 0) mask |= 0x80 >> x;
    }
    masks[y] = mask;
  }
  return masks.toString("hex");
}

describe("renderRescueFrames", () => {
  it("renders fixed-size ASCII and Latin-1 glyphs with their pinned pixel shapes", async () => {
    const { pngs, sidecar } = rendered(
      await renderRescueFrames({ records: [record("identifiers", "A0O1lIéß")] }),
    );
    expect(pngs).toHaveLength(1);
    expect(sidecar).toBe("");
    const image = decodeFrame(pngs[0]);
    expect([image.width, image.height]).toEqual([154, 64]);
    // Independent row masks from the pinned BDF, in fixture input order.
    const expected = [
      "000018244242427e4242420000",
      "00001824424a52624224180000",
      "00003c424242424242423c0000",
      "000010305010101010107c0000",
      "000030101010101010107c0000",
      "00007c101010101010107c0000",
      "00000810003c427e40423c0000",
      "000038444448504c42425c0000",
    ];
    expect(expected.map((_, i) => cellBitmap(image, 6 + i, 1))).toEqual(expected);
    expect(pixel(image, 69, 18)).toEqual([0, 0, 0, 255]);
    expect(pixel(image, 75, 18)).toEqual([255, 255, 255, 255]);
    expect(pixel(image, 69, 29)).toEqual([255, 255, 255, 255]);
  });

  it("preserves order and indentation across a wrap that crosses the frame boundary", async () => {
    const input = {
      records: [record("goal", "First\n  A01234B"), record("constraint", "éZ")],
      limits: { maxWidth: 160, maxHeight: 60, maxFrames: 2 },
    };
    const output = rendered(await renderRescueFrames(input));
    const { manifest, pngs } = output;
    expect(manifest.sourceRanges).toEqual([
      { itemId: input.records[0]?.itemId, firstLine: 1, lastLine: 2 },
      { itemId: input.records[1]?.itemId, firstLine: 3, lastLine: 3 },
    ]);
    expect(manifest.frames).toMatchObject([
      {
        number: 1,
        firstLine: 1,
        lastLine: 2,
        firstRow: 1,
        lastRow: 2,
        width: 154,
        height: 48,
      },
      {
        number: 2,
        firstLine: 2,
        lastLine: 3,
        firstRow: 3,
        lastRow: 4,
        width: 88,
        height: 48,
      },
    ]);
    expect(manifest.method).toBe("snapcompact");
    expect(manifest.mimeType).toBe("image/png");
    expect(manifest.sourceUtf8Bytes).toBe(18);
    expect(manifest.frames.map((frame) => frame.sha256)).toEqual(
      await Promise.all(pngs.map((png) => sha256(new Uint8Array(png)))),
    );
    expect(manifest.totalPngBytes).toBe(pngs.reduce((total, png) => total + png.length, 0));
    expect(manifest.totalBase64Bytes).toBe(
      pngs.reduce((total, png) => total + png.toString("base64").length, 0),
    );

    const first = decodeFrame(pngs[0]);
    const second = decodeFrame(pngs[1]);
    expect(cellBitmap(first, 6, 0)).toBe("000010305010101010107c0000");
    expect(cellBitmap(second, 6, 0)).toBe("00003c424202041820407e0000");
    expect(cellBitmap(first, 6, 2)).toBe("00000000000000000000000000");
    expect(cellBitmap(first, 7, 2)).toBe("00000000000000000000000000");
    expect(cellBitmap(first, 8, 2)).toBe("000018244242427e4242420000");
    expect(cellBitmap(second, 2, 1)).toBe("00003c424202041820407e0000");
    expect(cellBitmap(second, 4, 1)).toBe("0000000010107c101000000000");
    expect(cellBitmap(second, 6, 1)).toBe("00007844424478444244780000");
    expect(cellBitmap(second, 6, 2)).toBe("00000810003c427e40423c0000");
    expect(await renderRescueFrames(input)).toEqual(output);
  });

  it("copies complete unsupported lines, including mixed text, into a numbered UTF-8 sidecar", async () => {
    const latinAndCjk = "\t  path_漢字 trailing  ";
    const arabic = "مرحبا";
    const decomposed = "Cafe\u0301";
    const emoji = "emoji 👩🏽‍💻 🧪";
    const { manifest, sidecar, pngs } = rendered(
      await renderRescueFrames({
        records: [
          record("first", `café\r\n${latinAndCjk}\r\n${arabic}`),
          record("second", `${decomposed}\n${emoji}\nSidecar`),
        ],
      }),
    );
    const expected = `2: ${latinAndCjk}\n3: ${arabic}\n4: ${decomposed}\n5: ${emoji}`;
    expect(Buffer.from(sidecar, "utf8")).toEqual(Buffer.from(expected, "utf8"));
    expect(manifest.sidecar).toEqual({
      lineNumbers: [2, 3, 4, 5],
      utf8Bytes: Buffer.byteLength(expected),
      sha256: await sha256(new TextEncoder().encode(expected)),
    });
    const image = decodeFrame(pngs[0]);
    expect(cellBitmap(image, 9, 1)).toBe("00000810003c427e40423c0000");
    expect(cellBitmap(image, 4, 2)).toBe("00004020100804081020400000");
    expect(cellBitmap(image, 6, 2)).toBe("00003c4240403c0202423c0000");
    expect(cellBitmap(image, 4, 6)).toBe("00001010101010101010100000");
    expect(cellBitmap(image, 6, 6)).toBe("00003c4240403c0202423c0000");
    expect(image.width).toBe(143);
  });

  it("counts UTF-8 bytes and numbering at the sidecar limit", async () => {
    const lastLine = "é".repeat(2_045) + "x\u0301";
    const records = [record("mixed", `A\n${lastLine}`)];
    const fit = rendered(await renderRescueFrames({ records }));
    expect(fit.sidecar).toBe(`2: ${lastLine}`);
    expect(fit.manifest.sidecar.utf8Bytes).toBe(4_096);
    expect(await renderRescueFrames({ records: [record("mixed", `A\n${lastLine}a`)] })).toEqual({
      status: "unavailable",
      reason: "sidecar-budget",
    });
    expect(await renderRescueFrames({ records, limits: { maxSidecarBytes: 4_095 } })).toEqual({
      status: "unavailable",
      reason: "sidecar-budget",
    });
  });

  it("fits only whole cells and refuses a fifth frame even when given larger limits", async () => {
    const text = "A".repeat(133) + "\n" + Array.from({ length: 379 }, () => "A").join("\n");
    const limits = { maxWidth: 2_000, maxHeight: 2_000, maxFrames: 5 };
    const output = rendered(await renderRescueFrames({ records: [record("large", text)], limits }));
    expect(
      output.manifest.frames.map(({ width, height, firstLine, lastLine }) => [
        width,
        height,
        firstLine,
        lastLine,
      ]),
    ).toEqual([
      [1_529, 1_536, 1, 95],
      [77, 1_536, 96, 190],
      [77, 1_536, 191, 285],
      [77, 1_536, 286, 380],
    ]);
    expect(await renderRescueFrames({ records: [record("large", text + "\nB")], limits })).toEqual({
      status: "unavailable",
      reason: "frame-budget",
    });
  });

  it("requires the complete ordered set to fit the PNG and base64 byte budgets", async () => {
    const input = { records: [record("two-frames", "A\nB")], limits: { maxHeight: 32 } };
    const { manifest, pngs } = rendered(await renderRescueFrames(input));
    expect(pngs).toHaveLength(2);
    const maxPngBytes = Math.max(...pngs.map((png) => png.length));
    const limits = {
      ...input.limits,
      maxPngBytes,
      maxTotalPngBytes: manifest.totalPngBytes,
      maxBase64Bytes: manifest.totalBase64Bytes,
    };
    expect(rendered(await renderRescueFrames({ ...input, limits })).pngs).toEqual(pngs);
    expect(
      await renderRescueFrames({ ...input, limits: { ...limits, maxPngBytes: maxPngBytes - 1 } }),
    ).toEqual({ status: "unavailable", reason: "png-budget" });
    expect(
      await renderRescueFrames({
        ...input,
        limits: { ...limits, maxTotalPngBytes: manifest.totalPngBytes - 1 },
      }),
    ).toEqual({ status: "unavailable", reason: "png-budget" });
    expect(
      await renderRescueFrames({
        ...input,
        limits: { ...limits, maxBase64Bytes: manifest.totalBase64Bytes - 1 },
      }),
    ).toEqual({ status: "unavailable", reason: "base64-budget" });
  });

  it.each([
    { text: "é".repeat(65_537), reason: "input-budget" },
    { text: "A\nbad\uD800", reason: "invalid-text" },
    { text: "\n \n漢字", reason: "no-renderable-text" },
  ])("fails closed with $reason for invalid or unusable source", async ({ text, reason }) => {
    expect(await renderRescueFrames({ records: [record("source", text)] })).toEqual({
      status: "unavailable",
      reason,
    });
  });

  it("pads a short frame to the 64 px floor unless the caller's limit is tighter", async () => {
    const lines = Array.from({ length: 96 }, (_, index) => `line ${index + 1}`).join("\n");
    const { pngs } = rendered(await renderRescueFrames({ records: [record("long", lines)] }));
    expect(pngs.map((png) => decodeFrame(png).height)).toEqual([1536, 64]);
    const tight = rendered(
      await renderRescueFrames({ records: [record("one", "A")], limits: { maxHeight: 32 } }),
    );
    expect(decodeFrame(tight.pngs[0]).height).toBe(32);
  });

  it("sends lines with a no-break space or a soft hyphen to the sidecar", async () => {
    const { manifest, sidecar } = rendered(
      await renderRescueFrames({
        records: [record("latin1", "plain\nno\u00a0break\nsoft\u00adhyphen")],
      }),
    );
    expect(manifest.sidecar.lineNumbers).toEqual([2, 3]);
    expect(sidecar).toContain("no\u00a0break");
    expect(sidecar).toContain("soft\u00adhyphen");
  });

  it.each([
    { name: "no records", input: { records: [] } },
    {
      name: "a limit that is not a positive whole number",
      input: { records: [record("source", "A")], limits: { maxHeight: Number.NaN } },
    },
  ])("fails closed for $name", async ({ input }) => {
    expect((await renderRescueFrames(input)).status).toBe("unavailable");
  });

  it("keeps one encoder active across requests and discards a cancelled archive", async () => {
    const controller = new AbortController();
    const originalPack = PNG.prototype.pack;
    using pack = vi.spyOn(PNG.prototype, "pack").mockImplementation(function (this: PNG) {
      this.once("end", () => controller.abort());
      return originalPack.call(this);
    });
    const pending = renderRescueFrames({
      records: [record("first", "A\nB")],
      limits: { maxHeight: 32 },
      signal: controller.signal,
    });
    const otherInput = { records: [record("other", "C")] };
    expect(await renderRescueFrames(otherInput)).toEqual({ status: "unavailable", reason: "busy" });
    expect(await pending).toEqual({ status: "unavailable", reason: "cancelled" });
    expect(await renderRescueFrames({ ...otherInput, signal: controller.signal })).toEqual({
      status: "unavailable",
      reason: "cancelled",
    });
    expect(pack).toHaveBeenCalledTimes(1);
    expect(rendered(await renderRescueFrames(otherInput)).pngs).toHaveLength(1);
  });
});
