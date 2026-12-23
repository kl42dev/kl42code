import { useEffect, useRef } from "react";
import { AccessibilityInfo, Platform } from "react-native";

/**
 * Announces live feedback to iOS VoiceOver. Android TalkBack reads the sibling
 * `accessibilityLiveRegion="polite"` attribute on the rendered view.
 */
export function useAccessibilityAnnouncement(
  message: string | null,
  options?: { readonly skipInitial?: boolean },
): void {
  const previous = useRef(options?.skipInitial ? message : null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- announces live feedback messages to iOS VoiceOver through AccessibilityInfo
  useEffect(() => {
    if (message === previous.current) return;
    previous.current = message;
    if (message === null || message.length === 0) return;
    if (Platform.OS === "ios") AccessibilityInfo.announceForAccessibility(message);
  }, [message]);
}
