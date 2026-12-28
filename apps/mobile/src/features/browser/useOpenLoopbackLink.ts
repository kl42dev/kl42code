import { useFocusEffect, useNavigation } from "@react-navigation/native";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { isLoopbackWebUrl } from "@t3tools/shared/preview";
import * as Clipboard from "expo-clipboard";
import { msg } from "gt-react-native";
import { useCallback, useRef } from "react";
import { Platform } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { m } from "../../i18n/messages";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { appAtomRegistry } from "../../state/atom-registry";
import { previewEnvironment } from "../../state/preview";
import { environmentServerConfigsAtom } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

function canOpenServerBrowser(environmentId: EnvironmentId): boolean {
  return (
    appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities
      .serverBrowser === true &&
    appAtomRegistry.get(previewEnvironment.open.permissionAtom(environmentId))
  );
}

function alertLoopbackLink(url: string): void {
  Dialog.alert(
    m(msg("This link is on the computer")),
    m(
      msg("{host} is served by the machine running T3 Code, so it will not load on this device.", {
        host: new URL(url).host,
      }),
    ),
    [
      {
        text: m(msg("Copy link")),
        onPress: () => void Clipboard.setStringAsync(url).catch(() => undefined),
      },
      {
        text:
          Platform.OS === "ios"
            ? m(msg("Open in Safari anyway"))
            : m(msg("Open in browser anyway")),
        onPress: () => void tryOpenExternalUrl(url, "markdown-link"),
      },
      { text: m(msg("Cancel")), style: "cancel" },
    ],
  );
}

/**
 * Opens loopback links in the environment's server Browser; returns false for other links.
 * Leaving the screen or the thread drops a pending open, and a repeat tap does not open twice.
 */
export function useOpenLoopbackLink(scope: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
}) {
  const { environmentId, threadId } = scope;
  const navigation = useNavigation();
  const openPreview = useAtomCommand(previewEnvironment.open, { reportFailure: false });
  const pending = useRef<{
    readonly url: string;
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
  } | null>(null);
  useFocusEffect(
    useCallback(
      () => () => {
        const request = pending.current;
        if (request?.environmentId === environmentId && request.threadId === threadId) {
          pending.current = null;
        }
      },
      [environmentId, threadId],
    ),
  );
  const openInServerBrowser = async (url: string, threadId: ThreadId) => {
    if (!canOpenServerBrowser(environmentId)) return "unavailable" as const;
    const result = await openPreview({
      environmentId,
      input: { threadId, url, runtime: "server" },
    });
    if (isAtomCommandInterrupted(result)) return "interrupted" as const;
    return result._tag === "Failure" ? ("unavailable" as const) : result.value.tabId;
  };
  return (url: string): boolean => {
    if (!isLoopbackWebUrl(url)) return false;
    if (pending.current?.url === url) return true;
    if (threadId === null) {
      alertLoopbackLink(url);
      return true;
    }
    const request = { url, environmentId, threadId };
    pending.current = request;
    void openInServerBrowser(url, threadId).then((outcome) => {
      if (pending.current !== request) return;
      pending.current = null;
      if (outcome === "interrupted") return;
      if (outcome === "unavailable") {
        alertLoopbackLink(url);
        return;
      }
      navigation.navigate("ThreadBrowserPreview", {
        environmentId: String(environmentId),
        threadId: String(threadId),
        tabId: outcome,
      });
    });
    return true;
  };
}
