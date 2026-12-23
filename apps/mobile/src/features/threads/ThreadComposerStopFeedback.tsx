import type { ComposerStopSnapshot } from "@t3tools/client-runtime/state/remote-composer-stop";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useRef } from "react";
import { AccessibilityInfo, Keyboard, Platform, Pressable, ScrollView, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import {
  createComposerStopAnnouncementTracker,
  type ComposerStopAnnouncementTracker,
} from "../../state/remoteComposerStop";
import {
  composerStopAnnouncement,
  presentComposerStopFeedback,
  type PresentedComposerStopEntry,
} from "./composerStopPresentation";
import { useOpenThreadLink } from "./useOpenThreadLink";

function entryKey(entry: PresentedComposerStopEntry, index: number): string {
  const child = entry.openChild?.child;
  if (child !== undefined) {
    return `${child.environmentId}:${child.threadId}:${index}`;
  }
  return `${entry.state}:${entry.destinationLabel ?? ""}:${index}`;
}

export type ThreadComposerStopFeedbackProps = {
  readonly snapshot: ComposerStopSnapshot;
  readonly onDismiss: () => void;
  readonly announcementTracker?: ComposerStopAnnouncementTracker | null;
} & (
  | {
      readonly onOpenChild: (child: ScopedThreadRef, destinationLabel: string | null) => void;
      readonly viaEnvironmentId?: never;
    }
  | {
      readonly viaEnvironmentId: EnvironmentId;
      readonly onOpenChild?: never;
    }
);

export function ThreadComposerStopFeedback(props: ThreadComposerStopFeedbackProps) {
  if (props.onOpenChild !== undefined) {
    return (
      <ThreadComposerStopFeedbackCard
        snapshot={props.snapshot}
        announcementTracker={props.announcementTracker}
        onDismiss={props.onDismiss}
        onOpenChild={props.onOpenChild}
      />
    );
  }
  return (
    <ThreadComposerStopFeedbackWithOpener
      viaEnvironmentId={props.viaEnvironmentId}
      snapshot={props.snapshot}
      announcementTracker={props.announcementTracker}
      onDismiss={props.onDismiss}
    />
  );
}

function ThreadComposerStopFeedbackWithOpener(props: {
  readonly viaEnvironmentId: EnvironmentId;
  readonly snapshot: ComposerStopSnapshot;
  readonly onDismiss: () => void;
  readonly announcementTracker?: ComposerStopAnnouncementTracker | null;
}) {
  const openThreadLink = useOpenThreadLink(props.viaEnvironmentId, {
    readPeerNames: false,
  });
  return (
    <ThreadComposerStopFeedbackCard
      snapshot={props.snapshot}
      announcementTracker={props.announcementTracker}
      onDismiss={props.onDismiss}
      onOpenChild={(child, destinationLabel) => {
        Keyboard.dismiss();
        openThreadLink(child, null, destinationLabel ?? String(child.environmentId));
      }}
    />
  );
}

function ThreadComposerStopFeedbackCard(props: {
  readonly snapshot: ComposerStopSnapshot;
  readonly onDismiss: () => void;
  readonly onOpenChild: (child: ScopedThreadRef, destinationLabel: string | null) => void;
  readonly announcementTracker?: ComposerStopAnnouncementTracker | null;
}) {
  const gt = useGT();
  const messages = useMessages();
  const presented = presentComposerStopFeedback(props.snapshot, messages);
  const announcement = composerStopAnnouncement(props.snapshot, messages);
  const fallbackTrackerRef = useRef<ComposerStopAnnouncementTracker | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- announces each remote Stop feedback state once to iOS VoiceOver via AccessibilityInfo
  useEffect(() => {
    let tracker = props.announcementTracker ?? null;
    if (tracker === null) {
      if (fallbackTrackerRef.current === null) {
        fallbackTrackerRef.current = createComposerStopAnnouncementTracker();
      }
      tracker = fallbackTrackerRef.current;
    }
    if (!tracker.claim(announcement) || announcement === null) return;
    if (Platform.OS === "ios") {
      if (typeof AccessibilityInfo?.announceForAccessibilityWithOptions === "function") {
        AccessibilityInfo.announceForAccessibilityWithOptions(announcement, { queue: true });
      } else if (typeof AccessibilityInfo?.announceForAccessibility === "function") {
        AccessibilityInfo.announceForAccessibility(announcement);
      }
    }
  }, [announcement, props.announcementTracker]);

  if (presented === null) return null;

  const headlineDotClassName =
    presented.headline === "unverified"
      ? "size-2 shrink-0 rounded-full bg-warning-foreground"
      : presented.headline === "confirmed"
        ? "size-2 shrink-0 rounded-full bg-foreground"
        : "size-2 shrink-0 rounded-full bg-foreground-muted";

  return (
    <View className="px-4 pb-2">
      <View className="gap-2 rounded-2xl border border-border-subtle bg-card px-3.5 py-3">
        <View className="flex-row items-center gap-2">
          <View className={headlineDotClassName} />
          <Text
            accessibilityLiveRegion="polite"
            className="min-w-0 flex-1 font-t3-medium text-sm text-foreground"
          >
            {presented.headlineText}
          </Text>
          {presented.canDismiss ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt("Dismiss stop status")}
              hitSlop={10}
              onPress={props.onDismiss}
              className="min-h-8 shrink-0 items-center justify-center px-1.5 active:opacity-60"
            >
              <Text className="font-t3-medium text-xs text-foreground-muted">{gt("Dismiss")}</Text>
            </Pressable>
          ) : null}
        </View>

        {presented.noticeText !== null ? (
          <Text
            accessibilityLiveRegion="polite"
            className="text-xs leading-4 text-foreground-secondary"
          >
            {presented.noticeText}
          </Text>
        ) : null}

        {presented.entries.length > 0 ? (
          <ScrollView
            bounces={false}
            nestedScrollEnabled
            style={{ flexGrow: 0, maxHeight: 220 }}
            contentContainerClassName="gap-2"
          >
            {presented.entries.map((entry, index) => {
              const openChild = entry.openChild;
              return (
                <View
                  key={entryKey(entry, index)}
                  className="gap-1 border-t border-border-subtle pt-2"
                >
                  <View className="flex-row flex-wrap items-center gap-x-2 gap-y-0.5">
                    <Text
                      className={
                        entry.state === "unverified"
                          ? "font-t3-medium text-xs text-warning-foreground"
                          : entry.state === "confirmed"
                            ? "font-t3-medium text-xs text-foreground"
                            : "font-t3-medium text-xs text-foreground-muted"
                      }
                    >
                      {entry.stateLabel}
                    </Text>
                    {entry.runningOnLabel !== null ? (
                      <Text className="min-w-0 shrink text-xs text-foreground-muted">
                        {entry.runningOnLabel}
                      </Text>
                    ) : null}
                  </View>

                  {entry.reasonText !== null ? (
                    <Text className="text-xs leading-4 text-foreground-secondary">
                      {entry.reasonText}
                    </Text>
                  ) : null}

                  {openChild !== null ? (
                    <Pressable
                      accessibilityRole="link"
                      accessibilityLabel={openChild.accessibilityLabel}
                      onPress={() => props.onOpenChild(openChild.child, entry.destinationLabel)}
                      hitSlop={6}
                      className="min-h-9 flex-row items-center self-start py-1 active:opacity-70"
                    >
                      <Text className="min-w-0 shrink font-t3-medium text-xs text-primary-text">
                        {openChild.label}
                      </Text>
                    </Pressable>
                  ) : null}
                </View>
              );
            })}
          </ScrollView>
        ) : null}
      </View>
    </View>
  );
}
