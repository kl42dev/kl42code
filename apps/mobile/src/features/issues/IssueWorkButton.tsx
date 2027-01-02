import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation } from "@react-navigation/native";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { issueWorkPrompt, threadLaunchIssue } from "@t3tools/client-runtime/issue-presentation";
import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { visibleLinkedThreads } from "@t3tools/client-runtime/state/threads";
import { AuthOrchestrationOperateScope, type IssueDetail } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useGT, useMessages } from "gt-react-native";
import { useRef } from "react";
import { View } from "react-native";

import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { Menu } from "../../components/ui/Menu";
import { m } from "../../i18n/messages";
import { useEnvironmentServerConfig } from "../../state/entities";
import { issueEnvironment } from "../../state/issues";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { environmentThreadShells } from "../../state/threads";
import {
  setComposerDraftText,
  updateComposerDraftSettings,
  waitForComposerDraftsLoaded,
} from "../../state/use-composer-drafts";
import { pullRequestAgentThreadActions } from "../pull-requests/pullRequestAgentTasks";
import { usePullRequestConnected } from "../pull-requests/usePullRequestConnected";
import { startMobileThread } from "../threads/startMobileThread";
import { issueTarget, type IssueParams } from "./issueParams";

/** The threads linked to an issue that the viewer's tag filter leaves visible. */
export function useIssueLinkedThreads(params: IssueParams, host: string, url: string) {
  const { environmentId, input } = issueTarget(params);
  const supported =
    useEnvironmentServerConfig(environmentId)?.environment.capabilities.issueLinkedThreads === true;
  const relations = useEnvironmentQuery(
    supported
      ? issueEnvironment.linkedThreads({
          environmentId,
          input: { tracker: input.tracker, host, scope: input.scope, key: input.key, url },
        })
      : null,
  );
  const hiddenKeys = useAtomValue(environmentThreadShells.hiddenThreadKeysAtom);
  const hidingAnywhere = useAtomValue(environmentThreadShells.anyEnvironmentHidingAtom);
  const loadedThreadRefs = useAtomValue(
    environmentThreadShells.environmentThreadRefsAtom(environmentId),
  );
  return {
    threads: visibleLinkedThreads(
      relations.data?.threads ?? [],
      environmentId,
      loadedThreadRefs,
      hiddenKeys,
      hidingAnywhere,
    ),
    loading: supported && relations.data === null && relations.error === null,
  };
}

/** Opens a prefilled new task for an issue, or a thread already linked to it. */
export function IssueWorkButton(props: {
  readonly params: IssueParams;
  readonly issue: IssueDetail;
}) {
  const { params, issue } = props;
  const gt = useGT();
  const messages = useMessages();
  const navigation = useNavigation();
  const { environmentId, input } = issueTarget(params);
  const { threads, loading } = useIssueLinkedThreads(params, issue.host, issue.url);
  const connected = usePullRequestConnected(params.environmentId);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  // Offline, the task waits in the outbox, so only a host that answered can refuse it here.
  const canStart = !connected || canOperate;
  const opening = useRef(false);
  const openThreadRoute = (route: ReactNavigation.RootParamList["Thread"]) =>
    navigation.dispatch(StackActions.push("Thread", route));
  const start = async () => {
    if (opening.current) return;
    opening.current = true;
    const result = await settlePromise(async () => {
      await waitForComposerDraftsLoaded();
      const draftId = startMobileThread({
        mode: "code",
        storeDraft: { environmentId, projectId: input.projectId },
      });
      updateComposerDraftSettings(draftId, {
        issue: threadLaunchIssue({ ...input, host: issue.host }, issue),
      });
      setComposerDraftText(draftId, issueWorkPrompt(issue));
      startMobileThread({
        mode: "code",
        openThreadRoute,
        code: { draftId, title: issue.displayKey },
      });
    });
    opening.current = false;
    if (AsyncResult.isFailure(result)) {
      const cause = squashAtomCommandFailure(result);
      Dialog.alert(gt("Couldn't open a thread"), errorDisplayMessage(cause, m) ?? gt("Try again."));
    }
  };

  if (!canStart) return null;
  if (threads.length === 0) {
    return (
      <Button
        size="compact"
        icon="square.and.pencil"
        label={gt("Work on issue")}
        disabled={connected && loading}
        onPress={() => void start()}
      />
    );
  }
  return (
    // As wide as the trigger: iOS anchors the menu to this view.
    <View className="self-start">
      <Menu
        title={gt("Continue thread")}
        actions={pullRequestAgentThreadActions(
          threads.map((thread) => ({ ...thread, title: thread.title || gt("Untitled thread") })),
          "ask",
          true,
          messages,
        )}
        onPressAction={({ nativeEvent }) => {
          if (nativeEvent.event === "ask:new") return void start();
          const thread = threads.find(({ id }) => nativeEvent.event === `ask:${id}`);
          if (thread) openThreadRoute({ environmentId, threadId: thread.id });
        }}
      >
        <Button
          size="compact"
          icon="bubble.left.and.bubble.right"
          label={gt("Continue thread")}
          onPress={() => undefined}
        />
      </Menu>
    </View>
  );
}
