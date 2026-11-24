// @effect-diagnostics-next-line nodeBuiltinImport:off -- Finalize each buffer's digest synchronously while holding the raster slot.
import * as NodeCrypto from "node:crypto";
import * as NodeZlib from "node:zlib";

import type { ContextRescueMethod, OrchestrationV2HistoricalMessage } from "@t3tools/contracts";
import { PNG } from "pngjs";

import { GLYPH_HEIGHT, GLYPH_WIDTH, glyphOffset, glyphRows } from "./glyphs.ts";

const CELL_WIDTH = 11;
const CELL_HEIGHT = 16;
const MIN_FRAME_HEIGHT = 64;
const LINE_NUMBER_CELLS = 3;
const LINE_PREFIX_CELLS = LINE_NUMBER_CELLS + 3;
const SIDECAR_MARKER = "Sidecar";
const MAX_SOURCE_BYTES = 128 * 1_024;
const MAX_PNG_BYTES = 1_024 * 1_024;
const MAX_FRAMES = 4;
const HARD_LIMITS = {
  maxWidth: 1_536,
  maxHeight: 1_536,
  maxFrames: MAX_FRAMES,
  maxPngBytes: MAX_PNG_BYTES,
  maxTotalPngBytes: MAX_FRAMES * MAX_PNG_BYTES,
  maxBase64Bytes: MAX_FRAMES * base64Bytes(MAX_PNG_BYTES),
  maxSidecarBytes: 4 * 1_024,
};

type RedactedRescueFrameRecord = Pick<OrchestrationV2HistoricalMessage, "itemId" | "text">;

export type RescueFrameLimits = Readonly<Partial<typeof HARD_LIMITS>>;

interface LineRange {
  readonly firstLine: number;
  readonly lastLine: number;
}

interface SourceRange extends LineRange {
  readonly itemId: RedactedRescueFrameRecord["itemId"];
}

interface FrameEntry extends LineRange {
  readonly number: number;
  readonly firstRow: number;
  readonly lastRow: number;
  readonly width: number;
  readonly height: number;
  readonly sha256: string;
  readonly pngBytes: number;
  readonly base64Bytes: number;
}

export interface RescueFrameManifest {
  readonly version: 1;
  readonly method: Extract<ContextRescueMethod, "snapcompact">;
  readonly mimeType: "image/png";
  readonly sourceRanges: ReadonlyArray<SourceRange>;
  readonly sourceUtf8Bytes: number;
  readonly frames: ReadonlyArray<FrameEntry>;
  readonly totalPngBytes: number;
  readonly totalBase64Bytes: number;
  readonly sidecar: {
    readonly lineNumbers: ReadonlyArray<number>;
    readonly utf8Bytes: number;
    readonly sha256: string;
  };
}

type UnavailableReason =
  | "busy"
  | "cancelled"
  | "invalid-limits"
  | "invalid-text"
  | "input-budget"
  | "frame-budget"
  | "sidecar-budget"
  | "png-budget"
  | "base64-budget"
  | "no-renderable-text"
  | "encode-failed";

interface Unavailable {
  readonly status: "unavailable";
  readonly reason: UnavailableReason;
}

export type RenderRescueFramesResult =
  | {
      readonly status: "rendered";
      readonly manifest: RescueFrameManifest;
      readonly pngs: ReadonlyArray<Buffer>;
      readonly sidecar: string;
    }
  | Unavailable;

export interface RenderRescueFramesInput {
  readonly records: ReadonlyArray<RedactedRescueFrameRecord>;
  readonly limits?: RescueFrameLimits;
  readonly signal?: AbortSignal;
}

function unavailable(reason: UnavailableReason): Unavailable {
  return { status: "unavailable", reason };
}

function base64Bytes(pngBytes: number): number {
  return 4 * Math.ceil(pngBytes / 3);
}

function resolveLimits(overrides: RescueFrameLimits | undefined) {
  const limits = { ...HARD_LIMITS };
  for (const key of Object.keys(limits) as Array<keyof RescueFrameLimits>) {
    const candidate = overrides?.[key];
    if (candidate === undefined) continue;
    if (!Number.isSafeInteger(candidate) || candidate < 0) return undefined;
    limits[key] = Math.min(limits[key], candidate);
  }
  return limits;
}

interface LayoutRow {
  readonly line: number;
  readonly text: string;
}

interface Layout {
  readonly rows: ReadonlyArray<LayoutRow>;
  readonly sourceRanges: ReadonlyArray<SourceRange>;
  readonly sourceUtf8Bytes: number;
  readonly sidecar: string;
  readonly sidecarLineNumbers: ReadonlyArray<number>;
  readonly sidecarUtf8Bytes: number;
}

function* sourceLines(text: string) {
  let start = 0;
  for (let newline = text.indexOf("\n"); newline !== -1; newline = text.indexOf("\n", start)) {
    const end = newline > start && text[newline - 1] === "\r" ? newline - 1 : newline;
    yield text.slice(start, end);
    start = newline + 1;
  }
  yield text.slice(start);
}

function hasGlyphs(line: string): boolean {
  for (let index = 0; index < line.length; index += 1) {
    if (glyphOffset(line.charCodeAt(index)) < 0) return false;
  }
  return true;
}

function planLayout(
  records: ReadonlyArray<RedactedRescueFrameRecord>,
  contentColumns: number,
  maxRows: number,
  maxSidecarBytes: number,
): Layout | Unavailable {
  if (records.length > maxRows) return unavailable("frame-budget");

  const rows: LayoutRow[] = [];
  const sourceRanges: SourceRange[] = [];
  const sidecarEntries: string[] = [];
  const sidecarLineNumbers: number[] = [];
  let lineNumber = 0;
  let archiveBytes = 0;
  let sourceUtf8Bytes = 0;
  let sidecarUtf8Bytes = 0;
  let hasRasterText = false;

  for (const { itemId, text } of records) {
    if (archiveBytes + itemId.length + text.length > MAX_SOURCE_BYTES)
      return unavailable("input-budget");
    const textBytes = Buffer.byteLength(text, "utf8");
    archiveBytes += Buffer.byteLength(itemId, "utf8") + textBytes;
    if (archiveBytes > MAX_SOURCE_BYTES) return unavailable("input-budget");
    if (!text.isWellFormed() || !itemId.isWellFormed()) return unavailable("invalid-text");
    sourceUtf8Bytes += textBytes;

    const firstLine = lineNumber + 1;
    for (const line of sourceLines(text)) {
      lineNumber += 1;
      const number = String(lineNumber).padStart(LINE_NUMBER_CELLS);
      if (!hasGlyphs(line)) {
        if (rows.length === maxRows || contentColumns < SIDECAR_MARKER.length)
          return unavailable("frame-budget");
        const entry = `${lineNumber}: ${line}`;
        sidecarUtf8Bytes += Buffer.byteLength(entry, "utf8") + (sidecarEntries.length > 0 ? 1 : 0);
        if (sidecarUtf8Bytes > maxSidecarBytes) return unavailable("sidecar-budget");
        sidecarEntries.push(entry);
        sidecarLineNumbers.push(lineNumber);
        rows.push({ line: lineNumber, text: `${number} > ${SIDECAR_MARKER}` });
        continue;
      }

      // Keep code indentation and spacing even when wrapping cuts through a token.
      const neededRows = Math.max(1, Math.ceil(line.length / contentColumns));
      if (rows.length + neededRows > maxRows) return unavailable("frame-budget");
      for (let part = 0; part < neededRows; part += 1) {
        const start = part * contentColumns;
        const text = line.slice(start, start + contentColumns);
        rows.push({ line: lineNumber, text: `${number} ${part === 0 ? "|" : "+"} ${text}` });
      }
      hasRasterText ||= line.trim() !== "";
    }
    sourceRanges.push({ itemId, firstLine, lastLine: lineNumber });
  }

  if (!hasRasterText) return unavailable("no-renderable-text");
  return {
    rows,
    sourceRanges,
    sourceUtf8Bytes,
    sidecar: sidecarEntries.join("\n"),
    sidecarLineNumbers,
    sidecarUtf8Bytes,
  };
}

function drawRow(png: PNG, row: number, text: string): void {
  const rowStart = row * CELL_HEIGHT * png.width;
  for (let cell = 0; cell < text.length; cell += 1) {
    const glyph = glyphOffset(text.charCodeAt(cell));
    const cellStart = rowStart + cell * CELL_WIDTH;
    for (let y = 0; y < GLYPH_HEIGHT; y += 1) {
      const mask = glyphRows[glyph + y]!;
      if (mask === 0) continue;
      const lineStart = cellStart + y * png.width;
      for (let x = 0; x < GLYPH_WIDTH; x += 1) {
        if ((mask & (0x80 >> x)) !== 0) png.data[lineStart + x] = 0;
      }
    }
  }
}

function encodeFrame(
  header: string,
  rows: ReadonlyArray<LayoutRow>,
  width: number,
  height: number,
  maxBytes: number,
): Promise<Buffer | undefined> {
  const png = new PNG({
    inputColorType: 0,
    colorType: 0,
    filterType: 0,
    deflateStrategy: NodeZlib.constants.Z_DEFAULT_STRATEGY,
    deflateLevel: 3,
  });
  // Passing dimensions to the constructor would allocate four bytes per pixel.
  png.width = width;
  png.height = height;
  png.data = Buffer.alloc(width * height, 255);
  drawRow(png, 0, header);
  for (const [index, row] of rows.entries()) drawRow(png, index + 1, row.text);

  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    png.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > maxBytes) chunks.length = 0;
      else chunks.push(chunk);
    });
    png.once("error", reject);
    // Drain an over-budget encode before releasing the shared raster slot.
    png.once("end", () => resolve(bytes > maxBytes ? undefined : Buffer.concat(chunks, bytes)));
    png.pack();
  });
}

let rendering = false;

export async function renderRescueFrames(
  input: RenderRescueFramesInput,
): Promise<RenderRescueFramesResult> {
  if (input.signal?.aborted) return unavailable("cancelled");
  if (rendering) return unavailable("busy");
  rendering = true;
  try {
    const limits = resolveLimits(input.limits);
    if (limits === undefined) return unavailable("invalid-limits");
    const columns = Math.floor(limits.maxWidth / CELL_WIDTH);
    const rowsPerFrame = Math.floor(limits.maxHeight / CELL_HEIGHT) - 1;
    if (columns <= LINE_PREFIX_CELLS || rowsPerFrame < 1 || limits.maxFrames === 0)
      return unavailable("frame-budget");
    const layout = planLayout(
      input.records,
      columns - LINE_PREFIX_CELLS,
      rowsPerFrame * limits.maxFrames,
      limits.maxSidecarBytes,
    );
    if ("status" in layout) return layout;

    const frames: FrameEntry[] = [];
    const pngs: Buffer[] = [];
    let totalPngBytes = 0;
    let totalBase64Bytes = 0;
    for (let offset = 0; offset < layout.rows.length; offset += rowsPerFrame) {
      const rows = layout.rows.slice(offset, offset + rowsPerFrame);
      const number = frames.length + 1;
      const header = `Frame ${number}`;
      const width = Math.max(header.length, ...rows.map((row) => row.text.length)) * CELL_WIDTH;
      // Vision processors reject frames 32 px tall or less; OMP pads short pages to 64 px.
      const minHeight = Math.min(MIN_FRAME_HEIGHT, (rowsPerFrame + 1) * CELL_HEIGHT);
      const height = Math.max(minHeight, (rows.length + 1) * CELL_HEIGHT);
      const rawRoom = Math.min(limits.maxPngBytes, limits.maxTotalPngBytes - totalPngBytes);
      const wireRoom = 3 * Math.floor((limits.maxBase64Bytes - totalBase64Bytes) / 4);
      const maxBytes = Math.min(rawRoom, wireRoom);
      const overBudget = wireRoom < rawRoom ? "base64-budget" : "png-budget";
      if (maxBytes === 0) return unavailable(overBudget);

      let png: Buffer | undefined;
      try {
        png = await encodeFrame(header, rows, width, height, maxBytes);
      } catch {
        return unavailable(input.signal?.aborted ? "cancelled" : "encode-failed");
      }
      if (input.signal?.aborted) return unavailable("cancelled");
      if (png === undefined) return unavailable(overBudget);

      const pngWireBytes = base64Bytes(png.length);
      pngs.push(png);
      frames.push({
        number,
        firstLine: rows[0]!.line,
        lastLine: rows[rows.length - 1]!.line,
        firstRow: offset + 1,
        lastRow: offset + rows.length,
        width,
        height,
        sha256: NodeCrypto.createHash("sha256").update(png).digest("hex"),
        pngBytes: png.length,
        base64Bytes: pngWireBytes,
      });
      totalPngBytes += png.length;
      totalBase64Bytes += pngWireBytes;
    }

    return {
      status: "rendered",
      manifest: {
        version: 1,
        method: "snapcompact",
        mimeType: "image/png",
        sourceRanges: layout.sourceRanges,
        sourceUtf8Bytes: layout.sourceUtf8Bytes,
        frames,
        totalPngBytes,
        totalBase64Bytes,
        sidecar: {
          lineNumbers: layout.sidecarLineNumbers,
          utf8Bytes: layout.sidecarUtf8Bytes,
          sha256: NodeCrypto.createHash("sha256").update(layout.sidecar, "utf8").digest("hex"),
        },
      },
      pngs,
      sidecar: layout.sidecar,
    };
  } finally {
    rendering = false;
  }
}
