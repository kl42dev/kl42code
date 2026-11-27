import { RuntimeRequestId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  finishThreadRequestFocus,
  pendingThreadRequestFocus,
  requestThreadPendingRequestFocus,
  selectFocusedPendingRequest,
} from "./threadRequestFocus";

describe("threadRequestFocus", () => {
  it("scopes pending request focus to one thread and selects the named approval or question", () => {
    const req1 = RuntimeRequestId.make("req-1");
    const req2 = RuntimeRequestId.make("req-2");
    const items = [{ requestId: req1 }, { requestId: req2 }];

    expect(selectFocusedPendingRequest(items, null)?.requestId).toBe(req1);

    requestThreadPendingRequestFocus("env-a:thread-1", req2);
    expect(pendingThreadRequestFocus("env-a:thread-1")).toBe(req2);
    expect(pendingThreadRequestFocus("env-b:thread-1")).toBeNull();
    expect(
      selectFocusedPendingRequest(items, pendingThreadRequestFocus("env-a:thread-1"))?.requestId,
    ).toBe(req2);

    finishThreadRequestFocus("env-b:thread-1");
    expect(pendingThreadRequestFocus("env-a:thread-1")).toBe(req2);

    finishThreadRequestFocus("env-a:thread-1");
    expect(pendingThreadRequestFocus("env-a:thread-1")).toBeNull();
  });
});
