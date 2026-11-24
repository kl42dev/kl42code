import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import { ThreadToolsSnapshot, ToolkitPolicySummary } from "@t3tools/contracts";
import {
  threadToolsFutureDescriptorFixture,
  threadToolsReadFixtures,
  threadToolsRevisionFixture,
  type ThreadToolsCopyKey,
  type ThreadToolsReadFixture,
  type ThreadToolsReadKey,
  type ThreadToolsReadRole,
  type ThreadToolsReadState,
} from "@t3tools/client-runtime/state/thread-tools-fixtures";

const decodeSnapshot = Schema.decodeUnknownSync(ThreadToolsSnapshot);
const encodeSnapshot = Schema.encodeSync(ThreadToolsSnapshot);
const decodeSummary = Schema.decodeUnknownSync(ToolkitPolicySummary);
const encodeSummary = Schema.encodeSync(ToolkitPolicySummary);

describe("@t3tools/client-runtime/state/thread-tools-fixtures", () => {
  it("exports the shared read interface and fixtures through the package subpath", () => {
    const ownerFixture: ThreadToolsReadFixture = threadToolsReadFixtures.ownerWarm;
    const ownerRole: ThreadToolsReadRole = ownerFixture.role;
    const ownerState: ThreadToolsReadState = ownerFixture.state;
    const copyKeys: ReadonlyArray<ThreadToolsCopyKey> = ["unsupported", "read_only", "stale"];
    const previousKey: ThreadToolsReadKey = threadToolsRevisionFixture.previous.key;

    expect(ownerRole).toBe("direct_owner");
    expect(ownerState.status).toBe("ready");
    expect(copyKeys).toHaveLength(3);
    expect(previousKey.attachmentGeneration).toBe(4);
    expect(decodeSnapshot(threadToolsFutureDescriptorFixture.wire)).toEqual(
      threadToolsFutureDescriptorFixture.expected,
    );
    expect(
      decodeSnapshot(encodeSnapshot(threadToolsReadFixtures.ownerWarm.state.snapshot)),
    ).toEqual(threadToolsReadFixtures.ownerWarm.state.snapshot);
    expect(decodeSummary(encodeSummary(threadToolsReadFixtures.linked.state.summary))).toEqual(
      threadToolsReadFixtures.linked.state.summary,
    );
  });
});
