import * as NodeZlib from "node:zlib";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import { describe, expect, it } from "vite-plus/test";

import nativeMessages from "./fixtures/messages-images.json" with { type: "json" };
import { createGatewayImageValidator } from "./gatewayImage.ts";

const MiB = 1024 * 1024;
const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const idat = pngChunk("IDAT", Buffer.from([120, 156, 99, 0, 0, 0, 1, 0, 1]));
const iend = pngChunk("IEND", Buffer.alloc(0));

function pngChunk(type: string, data: Buffer) {
  const chunk = Buffer.alloc(data.length + 12);
  chunk.writeUInt32BE(data.length);
  chunk.write(type, 4, 4, "ascii");
  data.copy(chunk, 8);
  chunk.writeUInt32BE(NodeZlib.crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return chunk;
}

function ihdr(width: number, height: number) {
  const data = Buffer.alloc(13);
  data.writeUInt32BE(width);
  data.writeUInt32BE(height, 4);
  data[8] = 8;
  data[9] = 2;
  return pngChunk("IHDR", data);
}

function png(width = 1, height = 1, size?: number) {
  const chunks = [signature, ihdr(width, height), idat, iend];
  if (size !== undefined) {
    const metadata = Buffer.alloc(size - 78, 65);
    metadata[1] = 0;
    chunks.splice(2, 0, pngChunk("tEXt", metadata));
  }
  return Buffer.concat(chunks);
}

function jpegSegment(marker: number, data: readonly number[]) {
  const size = data.length + 2;
  return Buffer.from([255, marker, size >>> 8, size & 255, ...data]);
}

function jpeg(frame = 0xc0, scans?: Buffer) {
  return Buffer.concat([
    Buffer.from([255, 216]),
    jpegSegment(frame, [8, 0, 2, 0, 3, 1, 1, 0x11, 0]),
    jpegSegment(0xdd, [0, 1]),
    scans ??
      Buffer.from([
        ...jpegSegment(0xda, [1, 1, 0, 0, frame === 0xc2 ? 0 : 63, 0]),
        1,
        255,
        0,
        2,
        255,
        208,
        3,
      ]),
    Buffer.from([255, 217]),
  ]);
}

function rejectBytes(mime: string, bytes: Buffer, code: string) {
  expect(createGatewayImageValidator().fromBase64(mime, bytes.toString("base64"))).toEqual(
    Result.fail({ code }),
  );
}

describe("gateway image framing", () => {
  it("accepts both native static formats with exact dimensions and redacted bytes", () => {
    const validator = createGatewayImageValidator();
    for (const message of nativeMessages.nativeRequests.mixedAttachment.body.messages) {
      if (!Array.isArray(message.content)) continue;
      for (const item of message.content) {
        if (item.type !== "image" || item.source === undefined) continue;
        const { media_type: mime, data } = item.source;
        const image = Result.getOrThrow(validator.fromBase64(mime, data));
        expect(image).toMatchObject({
          type: "image",
          mime,
          width: 21,
          height: 13,
          byteLength: mime === "image/png" ? 93 : 1172,
        });
        expect(Redacted.value(image.base64) === data).toBe(true);
        expect(JSON.stringify(image).includes(data)).toBe(false);
      }
    }
  });

  it.each([
    ["remote path", "https://127.0.0.1/screenshot.png", "unsupported-image-placement"],
    ["inline path", "/workspace/screenshot.png", "unsupported-image-placement"],
    ["unsupported MIME", "data:image/webp;base64,QUJD", "unsupported-media-type"],
    ["noncanonical prefix", "data:IMAGE/png;base64,QUJD", "unsupported-media-type"],
    ["missing base64", "data:image/png,QUJD", "unsupported-media-type"],
    ["URL-safe alphabet", "data:image/png;base64,AA-=", "unsupported-media-type"],
    ["missing padding", "data:image/png;base64,AAA", "unsupported-media-type"],
    ["excess padding", "data:image/png;base64,====", "unsupported-media-type"],
    ["nonzero two padding bits", "data:image/png;base64,AAB=", "unsupported-media-type"],
    ["nonzero four padding bits", "data:image/png;base64,AB==", "unsupported-media-type"],
    ["whitespace", "data:image/png;base64,AA A", "unsupported-media-type"],
  ])("refuses %s before decoding", (_, url, code) => {
    expect(createGatewayImageValidator().fromDataUrl(url)).toEqual(Result.fail({ code }));
  });

  it("rejects noncanonical padding even when Node decodes to an otherwise valid image", () => {
    const original = png(1, 1, 96 + 1).toString("base64");
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const index = original.length - 3;
    const changed =
      original.slice(0, index) + alphabet[alphabet.indexOf(original.charAt(index)) + 1] + "==";
    expect(Buffer.from(changed, "base64").equals(Buffer.from(original, "base64"))).toBe(true);
    expect(createGatewayImageValidator().fromBase64("image/png", changed)).toEqual(
      Result.fail({ code: "unsupported-media-type" }),
    );
  });

  it.each([
    [
      "signature suffix",
      () => Buffer.concat([signature.subarray(0, 4), Buffer.alloc(4), png().subarray(8)]),
    ],
    ["IHDR after another chunk", () => Buffer.concat([signature, idat, ihdr(1, 1), iend])],
    [
      "wrong IHDR length",
      () => Buffer.concat([signature, pngChunk("IHDR", Buffer.alloc(12)), idat, iend]),
    ],
    ["zero dimensions", () => png(0, 2)],
    ["CRC error", () => Buffer.concat([png().subarray(0, -1), Buffer.from([0])])],
    ["truncated chunk", () => png().subarray(0, -1)],
    [
      "oversized declared chunk",
      () =>
        Buffer.concat([
          signature,
          ihdr(1, 1),
          Buffer.from([255, 255, 255, 255]),
          idat.subarray(4),
          iend,
        ]),
    ],
    [
      "non-contiguous IDAT",
      () =>
        Buffer.concat([
          signature,
          ihdr(1, 1),
          idat,
          pngChunk("tEXt", Buffer.from("Name\0value")),
          idat,
          iend,
        ]),
    ],
    ["no IDAT", () => Buffer.concat([signature, ihdr(1, 1), iend])],
    ["bytes after IEND", () => Buffer.concat([png(), Buffer.from([0])])],
    ...["acTL", "fcTL", "fdAT", "iCCP", "zTXt"].map(
      (type) =>
        [
          type,
          () => Buffer.concat([signature, ihdr(1, 1), idat, pngChunk(type, Buffer.alloc(8)), iend]),
        ] as const,
    ),
    [
      "compressed iTXt",
      () =>
        Buffer.concat([
          signature,
          ihdr(1, 1),
          pngChunk("iTXt", Buffer.from("K\0\x01\0\0\0T")),
          idat,
          iend,
        ]),
    ],
    [
      "too many chunks",
      () =>
        Buffer.concat([
          signature,
          ihdr(1, 1),
          ...Array.from({ length: 4097 }, () => pngChunk("tEXt", Buffer.from("K\0T"))),
          idat,
          iend,
        ]),
    ],
  ] as const)("refuses PNG with %s", (_, bytes) => {
    rejectBytes("image/png", bytes(), "unsupported-media-type");
  });

  it("accepts progressive scans, byte stuffing and restarts without decoding pixels", () => {
    const scans = Buffer.concat([
      jpegSegment(0xda, [1, 1, 0, 0, 0, 0]),
      Buffer.from([25, 255, 0, 16, 255, 208, 22]),
      jpegSegment(0xda, [1, 1, 0, 1, 63, 0]),
      Buffer.from([33]),
    ]);
    const image = Result.getOrThrow(
      createGatewayImageValidator().fromBase64("image/jpeg", jpeg(0xc2, scans).toString("base64")),
    );
    expect(image).toMatchObject({ width: 3, height: 2, mime: "image/jpeg" });
  });

  it.each([
    ["PNG declared JPEG", "image/jpeg", () => png()],
    ["JPEG declared PNG", "image/png", () => jpeg()],
    ["truncated EOI", "image/jpeg", () => jpeg().subarray(0, -1)],
    ["trailing bytes", "image/jpeg", () => Buffer.concat([jpeg(), Buffer.from([0])])],
    [
      "segment length below two",
      "image/jpeg",
      () => Buffer.concat([Buffer.from([255, 216, 255, 224, 0, 1]), jpeg().subarray(2)]),
    ],
    [
      "segment length past EOF",
      "image/jpeg",
      () => Buffer.concat([Buffer.from([255, 216, 255, 224, 255, 255]), jpeg().subarray(2)]),
    ],
    ["unsupported arithmetic frame", "image/jpeg", () => jpeg(0xc9)],
    ["unsupported lossless frame", "image/jpeg", () => jpeg(0xc3)],
    [
      "zero height",
      "image/jpeg",
      () => {
        const bytes = jpeg();
        bytes[8] = 0;
        return bytes;
      },
    ],
    ["missing scan", "image/jpeg", () => jpeg(0xc0, Buffer.alloc(0))],
    ["restart out of scan", "image/jpeg", () => jpeg(0xc0, Buffer.from([255, 208]))],
    [
      "invalid baseline scan parameters",
      "image/jpeg",
      () => jpeg(0xc0, Buffer.from([...jpegSegment(0xda, [1, 1, 0, 0, 0, 0]), 10])),
    ],
    [
      "invalid progressive band",
      "image/jpeg",
      () => jpeg(0xc2, Buffer.from([...jpegSegment(0xda, [1, 1, 0, 4, 2, 0]), 10])),
    ],
    [
      "unescaped marker in scan",
      "image/jpeg",
      () => jpeg(0xc0, Buffer.from([...jpegSegment(0xda, [1, 1, 0, 0, 63, 0]), 255, 0x02])),
    ],
  ] as const)("refuses %s", (_, mime, bytes) => {
    rejectBytes(mime, bytes(), "unsupported-media-type");
  });
});

describe("request-wide image envelope", () => {
  it("counts each occurrence even when the image is identical", () => {
    const validator = createGatewayImageValidator();
    const encoded = png().toString("base64");
    for (let index = 0; index < 4; index++) {
      expect(Result.isSuccess(validator.fromBase64("image/png", encoded))).toBe(true);
    }
    expect(validator.fromBase64("image/png", encoded)).toEqual(
      Result.fail({ code: "media-budget-exceeded" }),
    );
  });

  it("allows exactly 2 MiB per image and 2.25 MiB total decoded", () => {
    const validator = createGatewayImageValidator();
    const large = png(1, 1, 2 * MiB).toString("base64");
    const small = png(1, 1, MiB / 4).toString("base64");
    expect(Result.isSuccess(validator.fromBase64("image/png", large))).toBe(true);
    expect(Result.isSuccess(validator.fromBase64("image/png", small))).toBe(true);
    expect(validator.fromBase64("image/png", png().toString("base64"))).toEqual(
      Result.fail({ code: "media-budget-exceeded" }),
    );
    rejectBytes("image/png", png(1, 1, 2 * MiB + 1), "media-budget-exceeded");
    const combination = createGatewayImageValidator();
    expect(Result.isSuccess(combination.fromBase64("image/png", large))).toBe(true);
    expect(combination.fromBase64("image/png", png(1, 1, MiB / 4 + 1).toString("base64"))).toEqual(
      Result.fail({ code: "media-budget-exceeded" }),
    );
  });

  it("enforces both axes, individual pixels and aggregate pixels on exact limits", () => {
    const validator = createGatewayImageValidator();
    const read = (width: number, height: number) =>
      validator.fromBase64("image/png", png(width, height).toString("base64"));
    expect(Result.isSuccess(read(4_096, 1))).toBe(true);
    expect(Result.isSuccess(read(3_000, 4_000))).toBe(true);
    expect(Result.isSuccess(read(1_000, 3_995))).toBe(true);
    expect(Result.isSuccess(read(904, 1))).toBe(true);
    for (const [width, height] of [
      [4_097, 1],
      [1, 4_097],
      [3_001, 4_000],
    ] as const) {
      rejectBytes("image/png", png(width, height), "media-budget-exceeded");
    }
    const aggregate = createGatewayImageValidator();
    expect(
      Result.isSuccess(aggregate.fromBase64("image/png", png(3_000, 4_000).toString("base64"))),
    ).toBe(true);
    expect(aggregate.fromBase64("image/png", png(2_001, 2_000).toString("base64"))).toEqual(
      Result.fail({ code: "media-budget-exceeded" }),
    );
  });
});
