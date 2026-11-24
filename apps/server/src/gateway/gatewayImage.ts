import * as NodeZlib from "node:zlib";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";

const MAX_IMAGES = 4;
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_IMAGE_BYTES = 2.25 * 1024 * 1024;
const MAX_AXIS = 4096;
const MAX_IMAGE_PIXELS = 12_000_000;
const MAX_TOTAL_PIXELS = 16_000_000;
const MAX_IMAGE_SEGMENTS = 4096;

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const PNG_DEPTHS = new Map([
  [0, [1, 2, 4, 8, 16]],
  [2, [8, 16]],
  [3, [1, 2, 4, 8]],
  [4, [8, 16]],
  [6, [8, 16]],
]);
const UNSUPPORTED_PNG_CHUNKS = new Set(["acTL", "fcTL", "fdAT", "iCCP", "zTXt"]);
const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

const unsupportedType = { code: "unsupported-media-type" } as const;
const unsupportedPlacement = { code: "unsupported-image-placement" } as const;
const overBudget = { code: "media-budget-exceeded" } as const;

type GatewayImageMime = "image/png" | "image/jpeg";
type ImageValidationFailure =
  | typeof unsupportedType
  | typeof unsupportedPlacement
  | typeof overBudget;
type Dimensions = { readonly width: number; readonly height: number };

export interface GatewayImage extends Dimensions {
  readonly type: "image";
  readonly mime: GatewayImageMime;
  readonly base64: Redacted.Redacted<string>;
  readonly byteLength: number;
  readonly detail?: "high";
}

function isUncompressedPngText(data: Buffer): boolean {
  const keywordEnd = data.indexOf(0);
  if (keywordEnd < 1 || keywordEnd > 79 || data.length < keywordEnd + 5) return false;
  if (data[keywordEnd + 1] !== 0 || data[keywordEnd + 2] !== 0) return false;
  const languageEnd = data.indexOf(0, keywordEnd + 3);
  return languageEnd !== -1 && data.indexOf(0, languageEnd + 1) !== -1;
}

function inspectPng(bytes: Buffer): Dimensions | undefined {
  if (
    bytes.length < 33 ||
    !bytes.subarray(0, 8).equals(PNG_SIGNATURE) ||
    bytes.readUInt32BE(8) !== 13 ||
    bytes.toString("latin1", 12, 16) !== "IHDR"
  ) {
    return undefined;
  }
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  const depth = bytes.readUInt8(24);
  const color = bytes.readUInt8(25);
  if (
    width === 0 ||
    height === 0 ||
    !PNG_DEPTHS.get(color)?.includes(depth) ||
    bytes[26] !== 0 ||
    bytes[27] !== 0 ||
    bytes.readUInt8(28) > 1
  ) {
    return undefined;
  }

  let palette = false;
  let imageDataBytes = 0;
  let dataState: "before" | "inside" | "after" = "before";
  let offset = PNG_SIGNATURE.length;
  for (let count = 0; count < MAX_IMAGE_SEGMENTS && offset + 12 <= bytes.length; count++) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString("latin1", offset + 4, offset + 8);
    const end = offset + 8 + length;
    if (end + 4 > bytes.length || !/^[A-Za-z]{2}[A-Z][A-Za-z]$/.test(type)) return undefined;
    if (NodeZlib.crc32(bytes.subarray(offset + 4, end)) !== bytes.readUInt32BE(end)) {
      return undefined;
    }
    if (type === "IEND") {
      return length === 0 && imageDataBytes > 0 && end + 4 === bytes.length
        ? { width, height }
        : undefined;
    }
    if (type === "IDAT") {
      if (dataState === "after" || (color === 3 && !palette)) return undefined;
      dataState = "inside";
      imageDataBytes += length;
    } else {
      if (dataState === "inside") dataState = "after";
      if (type === "IHDR" && offset !== PNG_SIGNATURE.length) return undefined;
      if (type === "PLTE") {
        if (
          palette ||
          dataState !== "before" ||
          color === 0 ||
          color === 4 ||
          length === 0 ||
          length % 3 !== 0 ||
          length > 768 ||
          (color === 3 && length / 3 > 2 ** depth)
        ) {
          return undefined;
        }
        palette = true;
      } else if (
        (type !== "IHDR" && /^[A-Z]/.test(type)) ||
        UNSUPPORTED_PNG_CHUNKS.has(type) ||
        (type === "iTXt" && !isUncompressedPngText(bytes.subarray(offset + 8, end)))
      ) {
        return undefined;
      }
    }
    offset = end + 4;
  }
  return undefined;
}

function readJpegScan(bytes: Buffer, start: number, restartInterval: number): number {
  let offset = start;
  let nextRestart = 0xd0;
  let hasData = false;
  while (offset < bytes.length) {
    const marker = bytes.indexOf(0xff, offset);
    if (marker === -1) return -1;
    hasData ||= marker > offset;
    offset = marker + 1;
    while (bytes[offset] === 0xff) offset++;
    const type = bytes[offset];
    if (type === 0 && offset === marker + 1) {
      hasData = true;
    } else if (type !== undefined && type >= 0xd0 && type <= 0xd7) {
      if (restartInterval === 0 || type !== nextRestart || !hasData) return -1;
      nextRestart = type === 0xd7 ? 0xd0 : type + 1;
      hasData = false;
    } else {
      return hasData ? marker : -1;
    }
    offset++;
  }
  return -1;
}

function inspectJpeg(bytes: Buffer): Dimensions | undefined {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined;
  let dimensions: Dimensions | undefined;
  let progressive = false;
  let restartInterval = 0;
  let sawScan = false;
  const components = new Set<number>();
  let offset = 2;
  for (let count = 0; count < MAX_IMAGE_SEGMENTS && offset < bytes.length; count++) {
    if (bytes[offset++] !== 0xff) return undefined;
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === 0xd9) return sawScan && offset === bytes.length ? dimensions : undefined;
    if (marker === undefined || offset + 2 > bytes.length) return undefined;

    const length = bytes.readUInt16BE(offset);
    const end = offset + length;
    if (length < 2 || end > bytes.length) return undefined;
    if (marker === 0xc0 || marker === 0xc2) {
      if (dimensions !== undefined || length < 11) return undefined;
      progressive = marker === 0xc2;
      const precision = bytes[offset + 2];
      const height = bytes.readUInt16BE(offset + 3);
      const width = bytes.readUInt16BE(offset + 5);
      const componentCount = bytes.readUInt8(offset + 7);
      if (
        width === 0 ||
        height === 0 ||
        (precision !== 8 && !(progressive && precision === 12)) ||
        componentCount === 0 ||
        length !== 8 + 3 * componentCount
      ) {
        return undefined;
      }
      for (let component = offset + 8; component < end; component += 3) {
        const id = bytes.readUInt8(component);
        if (components.has(id)) return undefined;
        components.add(id);
      }
      dimensions = { width, height };
    } else if (marker === 0xda) {
      if (dimensions === undefined || length < 8) return undefined;
      const componentCount = bytes.readUInt8(offset + 2);
      if (componentCount < 1 || componentCount > 4 || length !== 6 + 2 * componentCount) {
        return undefined;
      }
      const spectralStart = bytes.readUInt8(end - 3);
      const spectralEnd = bytes.readUInt8(end - 2);
      const approximation = bytes.readUInt8(end - 1);
      if (progressive) {
        const previousBit = approximation >>> 4;
        const nextBit = approximation & 15;
        if (
          spectralStart > spectralEnd ||
          spectralEnd > 63 ||
          (spectralStart === 0 ? spectralEnd !== 0 : componentCount !== 1) ||
          previousBit > 13 ||
          nextBit > 13 ||
          (previousBit !== 0 && previousBit !== nextBit + 1)
        ) {
          return undefined;
        }
      } else if (spectralStart !== 0 || spectralEnd !== 63 || approximation !== 0) {
        return undefined;
      }
      const selected = new Set<number>();
      for (let component = offset + 3; component < end - 3; component += 2) {
        const id = bytes.readUInt8(component);
        if (!components.has(id) || selected.has(id)) return undefined;
        selected.add(id);
      }
      offset = readJpegScan(bytes, end, restartInterval);
      if (offset < 0) return undefined;
      sawScan = true;
      continue;
    } else if (marker === 0xdd) {
      if (length !== 4) return undefined;
      restartInterval = bytes.readUInt16BE(offset + 2);
    } else if (
      marker !== 0xc4 &&
      marker !== 0xdb &&
      marker !== 0xfe &&
      (marker < 0xe0 || marker > 0xef)
    ) {
      return undefined;
    }
    offset = end;
  }
  return undefined;
}

function decodedBase64Size(data: string): number | undefined {
  if (data.length === 0 || data.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(data)) return undefined;
  const firstPad = data.indexOf("=");
  if (firstPad === -1) return (data.length / 4) * 3;
  const padding = data.length - firstPad;
  if (padding > 2 || (padding === 2 && !data.endsWith("=="))) return undefined;
  const trailing = BASE64_ALPHABET.indexOf(data.charAt(firstPad - 1));
  if ((trailing & (padding === 1 ? 0b11 : 0b1111)) !== 0) return undefined;
  return (data.length / 4) * 3 - padding;
}

export function createGatewayImageValidator() {
  let count = 0;
  let totalBytes = 0;
  let totalPixels = 0;

  function fromBase64(
    mime: string,
    data: string,
    detail?: GatewayImage["detail"],
  ): Result.Result<GatewayImage, ImageValidationFailure> {
    if (mime !== "image/png" && mime !== "image/jpeg") return Result.fail(unsupportedType);
    const byteLength = decodedBase64Size(data);
    if (byteLength === undefined) return Result.fail(unsupportedType);
    if (
      count === MAX_IMAGES ||
      byteLength > MAX_IMAGE_BYTES ||
      totalBytes + byteLength > MAX_TOTAL_IMAGE_BYTES
    ) {
      return Result.fail(overBudget);
    }
    const bytes = Buffer.from(data, "base64");
    const dimensions = mime === "image/png" ? inspectPng(bytes) : inspectJpeg(bytes);
    if (dimensions === undefined) return Result.fail(unsupportedType);
    const { width, height } = dimensions;
    const pixels = width * height;
    if (
      width > MAX_AXIS ||
      height > MAX_AXIS ||
      pixels > MAX_IMAGE_PIXELS ||
      totalPixels + pixels > MAX_TOTAL_PIXELS
    ) {
      return Result.fail(overBudget);
    }
    count++;
    totalBytes += byteLength;
    totalPixels += pixels;
    return Result.succeed({
      type: "image",
      mime,
      base64: Redacted.make(data),
      byteLength,
      ...dimensions,
      ...(detail === undefined ? {} : { detail }),
    });
  }

  return {
    fromBase64,
    fromDataUrl(
      url: string,
      detail?: GatewayImage["detail"],
    ): Result.Result<GatewayImage, ImageValidationFailure> {
      const prefix = /^data:(image\/png|image\/jpeg);base64,/.exec(url);
      const mime = prefix?.[1];
      if (mime === undefined || prefix === null) {
        return Result.fail(url.startsWith("data:") ? unsupportedType : unsupportedPlacement);
      }
      return fromBase64(mime, url.slice(prefix[0].length), detail);
    },
  };
}

export function containsTypedImagePart(value: unknown): boolean {
  const pending = [value];
  while (pending.length > 0) {
    const next = pending.pop();
    if (next === null || typeof next !== "object") continue;
    if (Array.isArray(next)) {
      for (const child of next) pending.push(child);
      continue;
    }
    const part = next as Readonly<Record<string, unknown>>;
    if (
      (part.type === "input_image" && ("image_url" in part || "file_id" in part)) ||
      (part.type === "image" && ("source" in part || "data" in part || "url" in part)) ||
      (part.type === "image_url" && "image_url" in part)
    ) {
      return true;
    }
    for (const child of Object.values(part)) pending.push(child);
  }
  return false;
}
