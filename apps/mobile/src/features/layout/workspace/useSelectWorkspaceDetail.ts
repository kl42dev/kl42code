import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useNavigation } from "@react-navigation/native";
import { useAdaptiveWorkspaceLayout } from "../adaptive-workspace-context";
import { scopedThreadKey } from "../../../lib/scopedEntities";
import { requestThreadListReveal } from "../../../state/thread-list-reveal";
import { startOpeningEnvironmentThread } from "../../../state/threads";
import {
  selectWorkspaceDetail,
  type WorkspaceDetail,
  type WorkspaceDetailSheet,
} from "./workspace-detail-selection";

const first = (value: string | readonly string[] | undefined) =>
  typeof value === "string" ? value : value?.[0];

function threadRefOf(detail: WorkspaceDetail) {
  if (detail.name !== "Thread") return null;
  const environmentId = first(detail.params?.environmentId);
  const threadId = first(detail.params?.threadId);
  return environmentId && threadId
    ? { environmentId: EnvironmentId.make(environmentId), threadId: ThreadId.make(threadId) }
    : null;
}

/** Starts loading a selected thread before navigation commits; see `startOpeningEnvironmentThread`. */
export function startOpeningDetail(detail: WorkspaceDetail) {
  const ref = threadRefOf(detail);
  if (ref) startOpeningEnvironmentThread(ref.environmentId, ref.threadId);
}

/** For a thread selected outside the thread list: the list shows its row. */
export function requestDetailReveal(detail: WorkspaceDetail) {
  const ref = threadRefOf(detail);
  if (ref) requestThreadListReveal(scopedThreadKey(ref.environmentId, ref.threadId));
}

/**
 * Shows a page in the detail column the way selecting its list row does. Inside the workspace
 * layout this also settles its panes; outside it, the root stack's router still does the rest.
 */
export function useSelectWorkspaceDetail() {
  const navigation = useNavigation();
  const { selectDetail } = useAdaptiveWorkspaceLayout();
  return (
    selectDetail ??
    ((detail: WorkspaceDetail, sheet?: WorkspaceDetailSheet) => {
      startOpeningDetail(detail);
      navigation.dispatch(selectWorkspaceDetail(detail, sheet));
    })
  );
}
