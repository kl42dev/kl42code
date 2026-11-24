// @effect-diagnostics-next-line nodeBuiltinImport:off - synchronous SHA-256 keys for Tasks rows and generations.
import * as NodeCrypto from "node:crypto";
import {
  THREAD_TASKS_MAX_FRAME_BYTES,
  THREAD_TASKS_MAX_ROW_BYTES,
  threadTasksJsonBytes,
  type PeerThreadChildStatusFrameV1,
  type PeerThreadChildStatusV1,
  type ThreadId,
  type ThreadTaskKey,
  type ThreadTaskRequestId,
  type ThreadTasksFrameV1,
  type ThreadTasksRowV1,
  type ThreadTasksSourceV1,
  type ThreadTaskStopSummaryV1,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { redactTeamHostCapabilityUrls } from "../cloud/TeamHostView.ts";
import type { ThreadTasksSnapshot } from "./ThreadTasksService.ts";

const utf8Encoder = new TextEncoder();

const THREAD_TASKS_MIN_PACING_MS = 250;
const THREAD_TASKS_MAX_BYTES_PER_SECOND = 48 * 1024;

export function threadTasksSha256(parts: ReadonlyArray<unknown>): ThreadTaskKey {
  const hash = NodeCrypto.createHash("sha256");
  hash.update(JSON.stringify(parts));
  return hash.digest("hex");
}

function boundUtf8String(raw: string, maxBytes: number): string {
  if (utf8Encoder.encode(raw).byteLength <= maxBytes) return raw;
  let bytes = 0;
  let out = "";
  for (const ch of raw) {
    const chBytes = utf8Encoder.encode(ch).byteLength;
    if (bytes + chBytes > maxBytes) break;
    out += ch;
    bytes += chBytes;
  }
  return out;
}

export function sanitizeTasksTitle(
  raw: string | null | undefined,
  options?: { readonly maxBytes?: number; readonly redactTeamHost?: boolean },
): string | undefined {
  if (raw === null || raw === undefined) return undefined;
  const cleaned = (options?.redactTeamHost === true ? redactTeamHostCapabilityUrls(raw) : raw)
    .replace(/\s+/gu, " ")
    .trim();
  if (cleaned.length === 0) return undefined;
  return boundUtf8String(cleaned, options?.maxBytes ?? 128);
}

function toWireRow(row: ThreadTasksRowV1): unknown {
  return {
    ...row,
    ...(row.startedAt === undefined ? {} : { startedAt: DateTime.formatIso(row.startedAt) }),
    ...(row.kind === "queue" ? { requestedAt: DateTime.formatIso(row.requestedAt) } : {}),
    ...(row.kind === "schedule" && row.nextRunAt !== undefined
      ? { nextRunAt: DateTime.formatIso(row.nextRunAt) }
      : {}),
  };
}

function toWireReceipt(receipt: ThreadTaskStopSummaryV1): unknown {
  return {
    ...receipt,
    requestedAt: DateTime.formatIso(receipt.requestedAt),
  };
}

/**
 * Keeps every emitted row within the 768-byte wire budget by shrinking optional
 * text first and omitting optional navigation before touching identities.
 */
export function enforceThreadTasksRowBudget(row: ThreadTasksRowV1): ThreadTasksRowV1 {
  if (threadTasksJsonBytes(toWireRow(row)) <= THREAD_TASKS_MAX_ROW_BYTES) return row;

  let candidate: ThreadTasksRowV1 = row;
  if (candidate.title !== undefined) {
    const shorter = boundUtf8String(candidate.title, 48);
    candidate = { ...candidate, title: shorter };
    if (threadTasksJsonBytes(toWireRow(candidate)) <= THREAD_TASKS_MAX_ROW_BYTES) return candidate;
  }
  if (candidate.kind === "native" && candidate.phase !== undefined) {
    const { phase: _phase, ...withoutPhase } = candidate;
    candidate = withoutPhase;
    if (threadTasksJsonBytes(toWireRow(candidate)) <= THREAD_TASKS_MAX_ROW_BYTES) return candidate;
  }
  if (candidate.title !== undefined) {
    const { title: _title, ...withoutTitle } = candidate;
    candidate = withoutTitle;
    if (threadTasksJsonBytes(toWireRow(candidate)) <= THREAD_TASKS_MAX_ROW_BYTES) return candidate;
  }
  if (candidate.navigation !== undefined) {
    const { navigation: _navigation, ...withoutNavigation } = candidate;
    candidate = withoutNavigation;
    if (threadTasksJsonBytes(toWireRow(candidate)) <= THREAD_TASKS_MAX_ROW_BYTES) return candidate;
  }
  if (
    (candidate.kind === "native" || candidate.kind === "delegate") &&
    candidate.subagent !== undefined
  ) {
    const { subagent: _subagent, ...withoutSubagent } = candidate;
    candidate = withoutSubagent;
  }
  return candidate;
}

type FrameEntry = Extract<ThreadTasksFrameV1, { readonly kind: "rows" }>["entries"][number];
type FrameRemoval = Extract<ThreadTasksFrameV1, { readonly kind: "patch" }>["removes"][number];

function toWireEntry(entry: FrameEntry): unknown {
  switch (entry.kind) {
    case "row":
      return { kind: "row", row: toWireRow(entry.row) };
    case "source":
      return entry;
    case "receipt":
      return { kind: "receipt", receipt: toWireReceipt(entry.receipt) };
  }
}

export function encodedFrameBytes(frame: ThreadTasksFrameV1): number {
  switch (frame.kind) {
    case "reset":
    case "ready":
      return threadTasksJsonBytes(frame);
    case "rows":
      return threadTasksJsonBytes({ ...frame, entries: frame.entries.map(toWireEntry) });
    case "patch":
      return threadTasksJsonBytes({ ...frame, upserts: frame.upserts.map(toWireEntry) });
  }
}

function stableJson(value: unknown): string {
  return JSON.stringify(value);
}

export function threadTasksPacingDelayMs(lastCutEncodedBytes: number): number {
  const byteDelay = Math.ceil((lastCutEncodedBytes / THREAD_TASKS_MAX_BYTES_PER_SECOND) * 1000);
  return Math.max(THREAD_TASKS_MIN_PACING_MS, byteDelay);
}

export function frameThreadTasksSnapshot(input: {
  readonly epoch: ThreadTaskRequestId;
  readonly revision: number;
  readonly snapshot: ThreadTasksSnapshot;
}): { readonly frames: ReadonlyArray<ThreadTasksFrameV1>; readonly encodedBytes: number } {
  const { epoch, revision, snapshot } = input;
  const reset: ThreadTasksFrameV1 = {
    version: 1,
    epoch,
    revision,
    kind: "reset",
    totalCount: snapshot.rows.length,
    ownerAvailability: snapshot.ownerAvailability,
  };
  const allEntries: Array<FrameEntry> = [
    ...snapshot.sources.map((source): FrameEntry => ({ kind: "source", source })),
    ...snapshot.rows.map((row): FrameEntry => ({ kind: "row", row })),
    ...snapshot.receipts.map((receipt): FrameEntry => ({ kind: "receipt", receipt })),
  ];

  const frames: Array<ThreadTasksFrameV1> = [reset];
  let encodedBytes = encodedFrameBytes(reset);
  let chunkIndex = 0;
  let current: Array<FrameEntry> = [];

  const flushChunk = () => {
    if (current.length === 0) return;
    const chunk: ThreadTasksFrameV1 = {
      version: 1,
      epoch,
      revision,
      kind: "rows",
      index: chunkIndex,
      entries: current,
    };
    frames.push(chunk);
    encodedBytes += encodedFrameBytes(chunk);
    chunkIndex += 1;
    current = [];
  };

  for (const entry of allEntries) {
    const candidateEntries = [...current, entry];
    const probe: ThreadTasksFrameV1 = {
      version: 1,
      epoch,
      revision,
      kind: "rows",
      index: chunkIndex,
      entries: candidateEntries,
    };
    if (current.length > 0 && encodedFrameBytes(probe) > THREAD_TASKS_MAX_FRAME_BYTES) {
      flushChunk();
      current = [entry];
    } else {
      current = candidateEntries;
    }
  }
  flushChunk();

  const ready: ThreadTasksFrameV1 = {
    version: 1,
    epoch,
    revision,
    kind: "ready",
    totalCount: snapshot.rows.length,
    finalChunkIndex: chunkIndex === 0 ? null : chunkIndex - 1,
    ...(snapshot.stopAll === undefined ? {} : { stopAll: snapshot.stopAll }),
  };
  frames.push(ready);
  encodedBytes += encodedFrameBytes(ready);
  return { frames, encodedBytes };
}

export function frameThreadTasksPatch(input: {
  readonly epoch: ThreadTaskRequestId;
  readonly revision: number;
  readonly baseRevision: number;
  readonly previous: ThreadTasksSnapshot;
  readonly next: ThreadTasksSnapshot;
}): { readonly frames: ReadonlyArray<ThreadTasksFrameV1>; readonly encodedBytes: number } | null {
  const { epoch, revision, baseRevision, previous, next } = input;
  if (previous.ownerAvailability !== next.ownerAvailability) {
    return frameThreadTasksSnapshot({ epoch, revision, snapshot: next });
  }

  const prevRows = new Map<ThreadTaskKey, string>(
    previous.rows.map((row) => [row.key, stableJson(toWireRow(row))]),
  );
  const nextRows = new Map<ThreadTaskKey, ThreadTasksRowV1>(next.rows.map((row) => [row.key, row]));
  const prevSources = new Map<ThreadTaskKey, string>(
    previous.sources.map((source) => [source.key, stableJson(source)]),
  );
  const nextSources = new Map<ThreadTaskKey, ThreadTasksSourceV1>(
    next.sources.map((source) => [source.key, source]),
  );
  const prevReceipts = new Map<ThreadTaskRequestId, string>(
    previous.receipts.map((receipt) => [receipt.operationId, stableJson(toWireReceipt(receipt))]),
  );
  const nextReceipts = new Map<ThreadTaskRequestId, ThreadTaskStopSummaryV1>(
    next.receipts.map((receipt) => [receipt.operationId, receipt]),
  );

  const upserts: Array<FrameEntry> = [];
  const removes: Array<FrameRemoval> = [];

  for (const [key, source] of nextSources) {
    if (prevSources.get(key) !== stableJson(source)) {
      upserts.push({ kind: "source", source });
    }
  }
  for (const key of prevSources.keys()) {
    if (!nextSources.has(key)) removes.push({ kind: "source", key });
  }
  for (const [key, row] of nextRows) {
    if (prevRows.get(key) !== stableJson(toWireRow(row))) {
      upserts.push({ kind: "row", row });
    }
  }
  for (const key of prevRows.keys()) {
    if (!nextRows.has(key)) removes.push({ kind: "row", key });
  }
  for (const [key, receipt] of nextReceipts) {
    if (prevReceipts.get(key) !== stableJson(toWireReceipt(receipt))) {
      upserts.push({ kind: "receipt", receipt });
    }
  }
  for (const key of prevReceipts.keys()) {
    if (!nextReceipts.has(key)) removes.push({ kind: "receipt", key });
  }

  const stopAllChanged = stableJson(previous.stopAll ?? null) !== stableJson(next.stopAll ?? null);
  if (upserts.length === 0 && removes.length === 0 && !stopAllChanged) {
    return null;
  }

  const frames: Array<ThreadTasksFrameV1> = [];
  let encodedBytes = 0;
  let chunkIndex = 0;
  let chunkUpserts: Array<FrameEntry> = [];
  let chunkRemoves: Array<FrameRemoval> = [];

  const flushPatchChunk = () => {
    if (chunkUpserts.length === 0 && chunkRemoves.length === 0 && chunkIndex > 0) return;
    const chunk: ThreadTasksFrameV1 = {
      version: 1,
      epoch,
      revision,
      kind: "patch",
      baseRevision,
      index: chunkIndex,
      upserts: chunkUpserts,
      removes: chunkRemoves,
    };
    frames.push(chunk);
    encodedBytes += encodedFrameBytes(chunk);
    chunkIndex += 1;
    chunkUpserts = [];
    chunkRemoves = [];
  };

  for (const upsert of upserts) {
    const candidate = [...chunkUpserts, upsert];
    const probe: ThreadTasksFrameV1 = {
      version: 1,
      epoch,
      revision,
      kind: "patch",
      baseRevision,
      index: chunkIndex,
      upserts: candidate,
      removes: chunkRemoves,
    };
    if (
      (chunkUpserts.length > 0 || chunkRemoves.length > 0) &&
      encodedFrameBytes(probe) > THREAD_TASKS_MAX_FRAME_BYTES
    ) {
      flushPatchChunk();
      chunkUpserts = [upsert];
    } else {
      chunkUpserts = candidate;
    }
  }

  for (const removal of removes) {
    const candidate = [...chunkRemoves, removal];
    const probe: ThreadTasksFrameV1 = {
      version: 1,
      epoch,
      revision,
      kind: "patch",
      baseRevision,
      index: chunkIndex,
      upserts: chunkUpserts,
      removes: candidate,
    };
    if (
      (chunkUpserts.length > 0 || chunkRemoves.length > 0) &&
      encodedFrameBytes(probe) > THREAD_TASKS_MAX_FRAME_BYTES
    ) {
      flushPatchChunk();
      chunkRemoves = [removal];
    } else {
      chunkRemoves = candidate;
    }
  }

  // Always emit at least one patch chunk (even when only stopAll changed) so baseRevision is carried.
  if (chunkIndex === 0 || chunkUpserts.length > 0 || chunkRemoves.length > 0) {
    flushPatchChunk();
  }

  const ready: ThreadTasksFrameV1 = {
    version: 1,
    epoch,
    revision,
    kind: "ready",
    totalCount: next.rows.length,
    finalChunkIndex: chunkIndex - 1,
    ...(next.stopAll === undefined ? {} : { stopAll: next.stopAll }),
  };
  frames.push(ready);
  encodedBytes += encodedFrameBytes(ready);
  return { frames, encodedBytes };
}

const ALL_PEER_CHILD_ACTIVITIES = [
  "foreground",
  "draining",
  "queue",
  "background",
  "pendingRequest",
  "completionWake",
  "watch",
  "delegation",
] as const;

const WORST_CASE_EPOCH = "00000000-0000-4000-8000-000000000000" as ThreadTaskRequestId;

/** Returns true only when a single child ID fits a worst-case 8-activity `rows` frame (<= 12 KiB). */
export function peerChildStatusFitsFrame(threadId: ThreadId): boolean {
  const probe: PeerThreadChildStatusFrameV1 = {
    version: 1,
    epoch: WORST_CASE_EPOCH,
    revision: 999_999_999,
    kind: "rows",
    index: 999_999,
    children: [
      {
        threadId,
        status: "active",
        activity: ALL_PEER_CHILD_ACTIVITIES,
      },
    ],
  };
  return threadTasksJsonBytes(probe) <= THREAD_TASKS_MAX_FRAME_BYTES;
}

export function framePeerChildStatuses(input: {
  readonly epoch: ThreadTaskRequestId;
  readonly revision: number;
  readonly statuses: ReadonlyArray<PeerThreadChildStatusV1>;
}): ReadonlyArray<PeerThreadChildStatusFrameV1> {
  const { epoch, revision, statuses } = input;
  const reset: PeerThreadChildStatusFrameV1 = {
    version: 1,
    epoch,
    revision,
    kind: "reset",
    totalCount: statuses.length,
  };
  const frames: Array<PeerThreadChildStatusFrameV1> = [reset];
  let chunkIndex = 0;
  let current: Array<PeerThreadChildStatusV1> = [];

  const flush = () => {
    if (current.length === 0) return;
    frames.push({
      version: 1,
      epoch,
      revision,
      kind: "rows",
      index: chunkIndex,
      children: current,
    });
    chunkIndex += 1;
    current = [];
  };

  for (const status of statuses) {
    const candidate = [...current, status];
    const probe: PeerThreadChildStatusFrameV1 = {
      version: 1,
      epoch,
      revision,
      kind: "rows",
      index: chunkIndex,
      children: candidate,
    };
    if (current.length > 0 && threadTasksJsonBytes(probe) > THREAD_TASKS_MAX_FRAME_BYTES) {
      flush();
      current = [status];
    } else {
      current = candidate;
    }
  }
  flush();

  frames.push({
    version: 1,
    epoch,
    revision,
    kind: "ready",
    totalCount: statuses.length,
    finalChunkIndex: chunkIndex === 0 ? null : chunkIndex - 1,
  });
  return frames;
}
