import { wsConnectIssueText, type WsConnectSettingsIssue } from "@t3tools/client-runtime/relay";
import { useMessages } from "gt-react-native";
import type { ReactNode } from "react";
import { KeyboardAvoidingView, Modal, Platform, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../../components/ui/AppText";
import { ScreenScrollView } from "../../../components/ui/ScreenScrollView";
import { SheetHeader } from "../../../components/ui/SheetHeader";

export function WsConnectIssueMessage({
  issue,
}: {
  readonly issue: WsConnectSettingsIssue | null;
}) {
  const m = useMessages();
  return issue ? (
    <Text
      accessibilityRole="alert"
      accessibilityLiveRegion="polite"
      className="text-sm text-danger-foreground"
    >
      {wsConnectIssueText(issue, m)}
    </Text>
  ) : null;
}

export function WsConnectSheet({
  title,
  onClose,
  children,
}: {
  readonly title: string;
  readonly onClose: () => void;
  readonly children: ReactNode;
}) {
  const insets = useSafeAreaInsets();
  return (
    <Modal
      animationType="slide"
      presentationStyle={Platform.OS === "ios" ? "pageSheet" : "fullScreen"}
      onRequestClose={onClose}
    >
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : undefined}
        className="flex-1 bg-screen"
      >
        <View
          className="flex-1"
          accessibilityViewIsModal
          style={{ paddingTop: Platform.OS === "android" ? insets.top : 0 }}
        >
          <SheetHeader presentation="inline" title={title} onClose={onClose} />
          <ScreenScrollView
            className="flex-1"
            contentContainerClassName="gap-3 px-5 pt-2"
            contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 20) }}
            keyboardShouldPersistTaps="handled"
          >
            {children}
          </ScreenScrollView>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}
