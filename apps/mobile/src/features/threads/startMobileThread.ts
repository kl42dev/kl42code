import type { ScopedProjectRef, SidebarMode } from "@t3tools/contracts";

import { createNewTaskDraft } from "../../state/use-composer-drafts";
import { requestMobileChatDraft } from "../home/useChatMode";
import type { NewTaskDraftRouteParams } from "./thread-route-state";

type ThreadRouteParams = ReactNavigation.RootParamList["Thread"];

interface MobileThreadRouteStart {
  readonly mode: SidebarMode;
  readonly openThreadRoute: (params: ThreadRouteParams) => void;
  readonly code?: NewTaskDraftRouteParams | (() => NewTaskDraftRouteParams);
}

interface MobileStoredDraftStart {
  readonly mode: "code";
  readonly storeDraft: ScopedProjectRef;
}

export function startMobileThread(request: MobileStoredDraftStart): string;
export function startMobileThread(request: MobileThreadRouteStart): void;
export function startMobileThread(request: MobileThreadRouteStart | MobileStoredDraftStart) {
  if ("storeDraft" in request) return createNewTaskDraft(request.storeDraft);
  const { mode, openThreadRoute, code } = request;
  if (mode === "chat") {
    requestMobileChatDraft((draft) => openThreadRoute({ draft }));
    return;
  }
  openThreadRoute({ draft: typeof code === "function" ? code() : (code ?? {}) });
}
