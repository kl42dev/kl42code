import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { SnoozePreset } from "@t3tools/client-runtime/state/thread-settled";
import { threadChipCopyTarget } from "@t3tools/client-runtime/thread-reference";
import { msg } from "gt-react-native";
import { m, type MessageResolver } from "../../i18n/messages";
import type { SnoozePresetSetting } from "@t3tools/contracts/settings";

import * as Dialog from "../../components/ui/Dialog";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { copyThreadReference } from "../../lib/copyThreadReference";
import { appAtomRegistry } from "../../state/atom-registry";
import { threadArrangementOpenAtom } from "../../state/thread-order";
import { resolveThreadListV2SnoozeMenuSelection } from "./threadListV2";
import { turnThreadIntoProject } from "./turnThreadIntoProject";

export interface ThreadRowMenuHandlers {
  readonly newThreadOnBranch: () => void;
  readonly settle: () => void;
  readonly unsettle: () => void;
  readonly snooze: (snoozedUntil: string) => void;
  readonly customSnooze: () => void;
  readonly unsnooze: () => void;
  readonly pin: () => void;
  readonly unpin: () => void;
  readonly setAutoSettle: (enabled: boolean) => void;
  readonly moveUp?: () => void;
  readonly moveDown?: () => void;
  readonly archive: () => void;
  readonly markUnread: () => void;
  readonly shareGuest?: () => void;
  readonly rename: () => void;
  readonly regenerateTitle: () => void;
  readonly delete: () => void;
}

/** Runs an action picked from `buildThreadRowMenuActions`. */
export function runThreadRowMenuAction(input: {
  readonly event: string;
  readonly resolve?: MessageResolver;
  readonly thread: EnvironmentThreadShell;
  readonly handlers: ThreadRowMenuHandlers;
  readonly displayedSnoozePresets: ReadonlyArray<SnoozePreset>;
  readonly snoozePresets: ReadonlyArray<SnoozePresetSetting> | undefined;
}) {
  const { event, thread, handlers, resolve = m } = input;
  switch (event) {
    case "new-thread-on-branch":
      return handlers.newThreadOnBranch();
    case "settle":
      return handlers.settle();
    case "unsettle":
      return handlers.unsettle();
    case "unsnooze":
      return handlers.unsnooze();
    case "pin":
      return handlers.pin();
    case "unpin":
      return handlers.unpin();
    case "auto-settle:enabled":
      return handlers.setAutoSettle(true);
    case "auto-settle:disabled":
      return handlers.setAutoSettle(false);
    case "arrange":
      return appAtomRegistry.set(threadArrangementOpenAtom, true);
    case "move-up":
      return handlers.moveUp?.();
    case "move-down":
      return handlers.moveDown?.();
    case "archive":
      return handlers.archive();
    case "mark-unread":
      return handlers.markUnread();
    case "rename":
      return handlers.rename();
    case "regenerate-title":
      return handlers.regenerateTitle();
    case "turn-into-project":
      return void turnThreadIntoProject(thread);
    case "share-guest":
      return handlers.shareGuest?.();
    case "copy-thread": {
      const target = threadChipCopyTarget(
        { environmentId: thread.environmentId, threadId: thread.id },
        thread.title,
        undefined,
        resolve,
      );
      void copyThreadReference(target).then((didCopy) => {
        if (!didCopy)
          Dialog.alert(target.failureTitle, resolve(msg("Try copying this thread again.")));
      });
      return;
    }
    case "copy-thread-id":
      return copyTextWithHaptic(thread.id, { target: "thread-id" });
    case "delete":
      return handlers.delete();
    case "snooze:custom":
      return handlers.customSnooze();
  }
  const snoozeSelection = resolveThreadListV2SnoozeMenuSelection({
    event,
    displayedPresets: input.displayedSnoozePresets,
    now: new Date(),
    presets: input.snoozePresets,
  });
  if (snoozeSelection._tag === "selected") {
    handlers.snooze(snoozeSelection.preset.snoozedUntil);
  } else if (snoozeSelection._tag === "expired") {
    Dialog.alert(
      resolve(msg("Could not snooze thread")),
      resolve(msg("That snooze time has passed. Choose another time.")),
    );
  }
}
