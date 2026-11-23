import type { ProviderReplayNdjsonRecord } from "@t3tools/contracts";
import type { PiDurableFeedFrame } from "@t3tools/contracts/piDurableHost";

import { acquireHostOwnership } from "../host/ownership.ts";
import { makeNativeSessions } from "../host/sessions.ts";
import { V1_OFFER } from "../protocol/management.ts";
import { fixtureInput, fixtureStorageId, nativeHome, offlineRuntime } from "./nativeFixture.ts";

const protocol = "pi-durable-state";
const version = "1";
const epoch = "00000000-0000-4000-8000-000000000001";
const subscriptionId = "fixture-subscription";

export async function recordNativeState(fixture?: Awaited<ReturnType<typeof offlineRuntime>>) {
  const runtime = fixture ?? (await offlineRuntime(["A committed offline answer."]));
  using home = nativeHome();
  const owner = acquireHostOwnership(home.input, V1_OFFER);
  const sessions = makeNativeSessions(owner, runtime);
  try {
    const opened = await sessions.create(fixtureStorageId);
    const { binding } = opened;
    await sessions.configure(binding, runtime.model);
    const { feed, release } = await sessions.observe(binding);
    try {
      const snapshot = feed.subscribe();
      if (snapshot.status !== "snapshot") throw new Error("Expected a fresh fixture snapshot.");
      const receipt = await sessions.submit(binding, fixtureInput);
      const frames: PiDurableFeedFrame[] = [];
      const signal = new AbortController().signal;
      let cursor = snapshot.cursor;
      while (true) {
        const frame = await feed.read(cursor, signal);
        if (frame === null) throw new Error("The fixture feed lost its barrier.");
        if (frame === undefined) continue;
        cursor = frame.cursor;
        frames.push({
          ...frame,
          kind: "feed",
          subscriptionId,
          binding,
          cursor: { ...cursor, epoch },
        });
        if (
          frame.body.type === "commit" &&
          frame.body.receipts.some((value) => value.id === receipt.id && value.status === "done")
        )
          break;
      }
      return {
        opened,
        receipt,
        frames,
        snapshot: { ...snapshot, cursor: { ...snapshot.cursor, epoch } },
      };
    } finally {
      await release();
    }
  } finally {
    try {
      await sessions.interruptAndClose();
    } finally {
      owner.release();
    }
  }
}

export function encodeNativeStateTrace(
  capture: Awaited<ReturnType<typeof recordNativeState>>,
  folded: boolean,
) {
  // Only the fixed faux script and its typed projections can enter the recorder.
  // Discovery, filesystem paths, authentication, and model configuration are excluded.
  const { opened, receipt, snapshot, frames } = capture;
  const records: ProviderReplayNdjsonRecord[] = [
    {
      type: "transcript_start",
      provider: "piDurable",
      protocol,
      version,
      scenario: folded ? "offline-text-folded" : "offline-text",
    },
    { type: "emit_inbound", label: "created", frame: { method: "create", ...opened } },
    { type: "emit_inbound", label: "snapshot", frame: { method: "subscribe", ...snapshot } },
    { type: "emit_inbound", label: "accepted", frame: { method: "submit", receipt } },
    ...frames.flatMap((frame): ProviderReplayNdjsonRecord[] =>
      folded && frame.kind === "feed" && (frame.body.type === "view" || frame.body.type === "tasks")
        ? []
        : [{ type: "emit_inbound", frame }],
    ),
    { type: "runtime_exit", status: "success" },
  ];
  return `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
}
