import {
  buildModeOlderSettledScopes,
  filterChatViewThreads,
  type ChatThreadClassificationContext,
} from "@t3tools/client-runtime/state/chat-mode";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts";
import { useMessages } from "gt-react-native";
import { useMemo, useState } from "react";

import { scopedThreadKey } from "../../lib/scopedEntities";
import { useOlderSettledShelf, useOlderSettledShelfGrowth } from "../../state/olderSettledShelf";
import {
  buildChatThreadListV2Items,
  THREAD_LIST_V2_SETTLED_INITIAL_COUNT,
  THREAD_LIST_V2_SETTLED_PAGE_COUNT,
  type ThreadListV2ListItem,
} from "./threadListV2";

const EMPTY_THREADS: ReadonlyArray<EnvironmentThreadShell> = [];
const EMPTY_ITEMS: ReadonlyArray<ThreadListV2ListItem> = [];
const EMPTY_KEY_SET: ReadonlySet<string> = new Set();

export function useMobileChatThreadList(input: {
  readonly enabled: boolean;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly classificationContext: ChatThreadClassificationContext;
  readonly settlementEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly snoozeEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly queuedThreadKeys: ReadonlySet<string>;
  readonly searchQuery: string;
  readonly matchedThreadKeys: ReadonlySet<string>;
  readonly selectedThreadKey: string | null;
  readonly now: string;
  readonly locale?: string;
}) {
  const m = useMessages();
  const [visibleCount, setVisibleCount] = useState(THREAD_LIST_V2_SETTLED_INITIAL_COUNT);
  const isSearching = input.searchQuery.trim().length > 0;

  const chatThreads = useMemo(
    () =>
      input.enabled
        ? filterChatViewThreads(input.threads, input.classificationContext)
        : EMPTY_THREADS,
    [input.classificationContext, input.enabled, input.threads],
  );

  const chatOlderSettledScopes = useMemo(
    () =>
      input.enabled
        ? buildModeOlderSettledScopes({
            mode: "chat",
            environmentIds: [...input.settlementEnvironmentIds],
            projects: input.projects,
            context: input.classificationContext,
          })
        : [],
    [input.classificationContext, input.enabled, input.projects, input.settlementEnvironmentIds],
  );

  const olderSettledShelf = useOlderSettledShelf({
    scopes: chatOlderSettledScopes,
    expanded: input.enabled,
    visibleCount: isSearching ? 0 : visibleCount,
  });

  const listedChatThreads = useMemo(
    () => (input.enabled ? chatThreads.filter(olderSettledShelf.isListed) : EMPTY_THREADS),
    [chatThreads, input.enabled, olderSettledShelf.isListed],
  );
  useOlderSettledShelfGrowth(olderSettledShelf, listedChatThreads);

  const visibleChatThreads = useMemo(() => {
    if (!input.enabled) return EMPTY_THREADS;
    if (isSearching || listedChatThreads.length <= visibleCount) return listedChatThreads;
    const sliced = listedChatThreads.slice(0, visibleCount);
    if (
      input.selectedThreadKey !== null &&
      !sliced.some(
        (thread) => scopedThreadKey(thread.environmentId, thread.id) === input.selectedThreadKey,
      )
    ) {
      const selected = listedChatThreads.find(
        (thread) => scopedThreadKey(thread.environmentId, thread.id) === input.selectedThreadKey,
      );
      if (selected) return [...sliced, selected];
    }
    return sliced;
  }, [input.enabled, input.selectedThreadKey, isSearching, listedChatThreads, visibleCount]);

  const hiddenCount =
    !input.enabled || isSearching
      ? 0
      : Math.max(0, listedChatThreads.length - visibleChatThreads.length) +
        olderSettledShelf.unloadedCount(chatThreads);

  const built = useMemo(
    () =>
      input.enabled
        ? buildChatThreadListV2Items(
            {
              threads: visibleChatThreads,
              now: input.now,
              ...(input.locale !== undefined ? { locale: input.locale } : {}),
              searchQuery: input.searchQuery,
              matchedThreadKeys: input.matchedThreadKeys,
              queuedThreadKeys: input.queuedThreadKeys,
              snoozeEnvironmentIds: input.snoozeEnvironmentIds,
              settlementEnvironmentIds: input.settlementEnvironmentIds,
            },
            m,
          )
        : null,
    [
      input.enabled,
      input.locale,
      input.matchedThreadKeys,
      input.now,
      input.queuedThreadKeys,
      input.searchQuery,
      input.settlementEnvironmentIds,
      input.snoozeEnvironmentIds,
      m,
      visibleChatThreads,
    ],
  );

  const showMore = () => setVisibleCount((count) => count + THREAD_LIST_V2_SETTLED_PAGE_COUNT);

  return {
    items: built?.items ?? EMPTY_ITEMS,
    contentOnlyThreadKeys: built?.contentOnlyThreadKeys ?? EMPTY_KEY_SET,
    hiddenCount,
    loading: olderSettledShelf.loading,
    failed: olderSettledShelf.failed,
    retry: olderSettledShelf.retry,
    showMore,
  };
}
