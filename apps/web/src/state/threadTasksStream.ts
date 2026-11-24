import {
  EnvironmentAuthorizationError,
  PeerLinkThreadReadError,
  ThreadTasksError,
  type EnvironmentId,
  type ThreadId,
  type ThreadTaskSelectionV1,
  type ThreadTaskStopSummaryV1,
} from "@t3tools/contracts";
import {
  ConnectionBlockedError,
  ConnectionTransientError,
} from "@t3tools/client-runtime/connection";
import { EnvironmentRpcUnavailableError, isRpcClientError } from "@t3tools/client-runtime/rpc";
import type { ThreadTasksState } from "@t3tools/client-runtime/state/thread-tasks";
import * as Schema from "effect/Schema";

const isEnvironmentAuthorizationError = Schema.is(EnvironmentAuthorizationError);
const isThreadTasksError = Schema.is(ThreadTasksError);
const isPeerLinkThreadReadError = Schema.is(PeerLinkThreadReadError);
const isConnectionBlockedError = Schema.is(ConnectionBlockedError);
const isConnectionTransientError = Schema.is(ConnectionTransientError);
const isEnvironmentRpcUnavailableError = Schema.is(EnvironmentRpcUnavailableError);

/**
 * Distinguishes lost/ambiguous transport replies (where the server may have executed the Stop and
 * replaying the same requestId recovers the receipt) from definite server rejections (where a new
 * requestId must be minted on a deliberate retry).
 */
export function isAmbiguousThreadTaskFailure(error: unknown): boolean {
  if (
    isEnvironmentAuthorizationError(error) ||
    isThreadTasksError(error) ||
    isPeerLinkThreadReadError(error) ||
    isConnectionBlockedError(error)
  ) {
    return false;
  }
  if (
    isRpcClientError(error) ||
    isEnvironmentRpcUnavailableError(error) ||
    isConnectionTransientError(error)
  ) {
    return true;
  }
  return true;
}

interface AmbiguousThreadTaskAttempt {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly selection: ThreadTaskSelectionV1;
  readonly requestId: string;
}

export function createThreadTaskDispatchTracker(generateId: () => string) {
  const ambiguousByKey = new Map<string, AmbiguousThreadTaskAttempt>();

  return {
    resolveRequestId(input: {
      readonly pendingKey: string;
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly selection: ThreadTaskSelectionV1;
      readonly explicitRequestId?: string;
      readonly freshRequestId?: boolean;
    }): string {
      if (input.explicitRequestId !== undefined) return input.explicitRequestId;
      const existing = ambiguousByKey.get(input.pendingKey);
      if (
        input.freshRequestId !== true &&
        existing !== undefined &&
        existing.environmentId === input.environmentId &&
        existing.threadId === input.threadId
      ) {
        return existing.requestId;
      }
      ambiguousByKey.delete(input.pendingKey);
      return generateId();
    },
    recordSuccess(pendingKey: string) {
      ambiguousByKey.delete(pendingKey);
    },
    recordFailure(input: {
      readonly pendingKey: string;
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly selection: ThreadTaskSelectionV1;
      readonly requestId: string;
      readonly error: unknown;
    }): { readonly ambiguous: boolean } {
      const ambiguous = isAmbiguousThreadTaskFailure(input.error);
      if (ambiguous) {
        ambiguousByKey.set(input.pendingKey, {
          environmentId: input.environmentId,
          threadId: input.threadId,
          selection: input.selection,
          requestId: input.requestId,
        });
      } else {
        ambiguousByKey.delete(input.pendingKey);
      }
      return { ambiguous };
    },
    peekReconciledReceipt(
      pendingKey: string,
      state: ThreadTasksState,
    ): ThreadTaskStopSummaryV1 | null {
      const attempt = ambiguousByKey.get(pendingKey);
      if (attempt === undefined) return null;
      return state.cut?.receipts.get(attempt.requestId) ?? null;
    },
    reconcileCut(pendingKey: string, state: ThreadTasksState): ThreadTaskStopSummaryV1 | null {
      const attempt = ambiguousByKey.get(pendingKey);
      if (attempt === undefined) return null;
      const receipt = state.cut?.receipts.get(attempt.requestId) ?? null;
      if (receipt !== null) {
        ambiguousByKey.delete(pendingKey);
      }
      return receipt;
    },
    clear() {
      ambiguousByKey.clear();
    },
  };
}
