import { useNavigation } from "@react-navigation/native";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { isLoopbackWebUrl } from "@t3tools/shared/preview";
import * as Clipboard from "expo-clipboard";
import { Platform } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { appAtomRegistry } from "../../state/atom-registry";
import { awaitThreadBrowserTab, previewEnvironment } from "../../state/preview";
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
    "This link is on the computer",
    `${new URL(url).host} is served by the machine running T3 Code, so it will not load on this device.`,
    [
      {
        text: "Copy link",
        onPress: () => void Clipboard.setStringAsync(url).catch(() => undefined),
      },
      {
        text: Platform.OS === "ios" ? "Open in Safari anyway" : "Open in browser anyway",
        onPress: () => void tryOpenExternalUrl(url, "markdown-link"),
      },
      { text: "Cancel", style: "cancel" },
    ],
  );
}

/** Opens loopback links in the environment's server Browser; returns false for other links. */
export function useOpenLoopbackLink() {
  const navigation = useNavigation();
  const openPreview = useAtomCommand(previewEnvironment.open, { reportFailure: false });
  const openInServerBrowser = async (
    url: string,
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ): Promise<boolean> => {
    if (!canOpenServerBrowser(environmentId)) return false;
    const result = await openPreview({
      environmentId,
      input: { threadId, url, runtime: "server" },
    });
    if (isAtomCommandInterrupted(result)) return true;
    if (result._tag === "Failure") return false;
    const tabId = result.value.tabId;
    await awaitThreadBrowserTab({ environmentId, threadId, tabId });
    navigation.navigate("ThreadBrowserPreview", {
      environmentId: String(environmentId),
      threadId: String(threadId),
      tabId,
    });
    return true;
  };
  return (
    url: string,
    scope: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId | null },
  ): boolean => {
    if (!isLoopbackWebUrl(url)) return false;
    const opened =
      scope.threadId === null
        ? Promise.resolve(false)
        : openInServerBrowser(url, scope.environmentId, scope.threadId);
    void opened.then((ok) => {
      if (!ok) alertLoopbackLink(url);
    });
    return true;
  };
}
