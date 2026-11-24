import type { RuntimeRequestId } from "@t3tools/contracts";

let pending: {
  readonly threadKey: string;
  readonly requestId: RuntimeRequestId;
  readonly sequence: number;
} | null = null;
let nextSequence = 0;
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

export function requestThreadPendingRequestFocus(
  threadKey: string,
  requestId: RuntimeRequestId,
): void {
  pending = { threadKey, requestId, sequence: ++nextSequence };
  notify();
}

export function pendingThreadRequestFocus(threadKey: string): RuntimeRequestId | null {
  return pending?.threadKey === threadKey ? pending.requestId : null;
}

export function pendingThreadRequestFocusSnapshot(
  threadKey: string,
): { readonly requestId: RuntimeRequestId; readonly sequence: number } | null {
  return pending?.threadKey === threadKey ? pending : null;
}

export function finishThreadRequestFocus(threadKey: string): void {
  if (pending?.threadKey !== threadKey) return;
  pending = null;
  notify();
}

export function subscribeThreadRequestFocus(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function selectFocusedPendingRequest<T extends { readonly requestId: RuntimeRequestId }>(
  items: ReadonlyArray<T>,
  focusedRequestId: RuntimeRequestId | null,
): T | null {
  if (focusedRequestId !== null) {
    const matched = items.find((item) => item.requestId === focusedRequestId);
    if (matched !== undefined) return matched;
  }
  return items[0] ?? null;
}
