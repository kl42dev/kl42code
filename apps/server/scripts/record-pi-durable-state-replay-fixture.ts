// @effect-diagnostics nodeBuiltinImport:off -- this fixture writer owns its two output files.
import * as NodeFSP from "node:fs/promises";

import {
  encodeNativeStateTrace,
  recordNativeState,
} from "../../../packages/provider-pi-durable/src/testkit/recordNativeState.ts";

const output = new URL(
  "../../../packages/provider-pi-durable/src/testkit/traces/",
  import.meta.url,
);
const capture = await recordNativeState();
await Promise.all([
  NodeFSP.writeFile(new URL("offline-text.jsonl", output), encodeNativeStateTrace(capture, false)),
  NodeFSP.writeFile(
    new URL("offline-text-folded.jsonl", output),
    encodeNativeStateTrace(capture, true),
  ),
]);
