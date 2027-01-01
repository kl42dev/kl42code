import {
  formatWsConnectAccountLabel,
  scheduleWsConnectWait,
  wsConnectCursorReset,
  wsConnectIssueText,
  wsConnectWaitSeconds,
  type WsConnectSettingsIssue,
  type WsConnectSettingsResult,
} from "@t3tools/client-runtime/relay";
import {
  WS_CONNECT_DISPLAY_NAME_MAX_LENGTH,
  type WsConnectAccountIdentity,
} from "@t3tools/contracts/wsConnectAuth";
import { useGT, useMessages } from "gt-react-native";
import {
  forwardRef,
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { Modal, Platform, type ScrollViewProps, View } from "react-native";
import { KeyboardAvoidingView, KeyboardAwareScrollView } from "react-native-keyboard-controller";
import Animated from "react-native-reanimated";
import { SafeAreaProvider, SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import { withUniwind } from "uniwind";

import { AppText as Text, AppTextInput } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import {
  ScreenScrollView,
  useScreenScrollViewProps,
} from "../../../components/ui/ScreenScrollView";
import { SheetHeader } from "../../../components/ui/SheetHeader";
import { NativeScrollViewMarker } from "../../../native/NativeScrollViewMarker";

export function WsConnectIssueMessage({
  issue,
}: {
  readonly issue: WsConnectSettingsIssue | null;
}) {
  const m = useMessages();
  const wait = issue?.code === "rateLimited";
  return issue ? (
    <Text
      role={wait ? "status" : "alert"}
      accessibilityLiveRegion="polite"
      className={wait ? "text-sm text-foreground-muted" : "text-sm text-danger-foreground"}
    >
      {wsConnectIssueText(issue, m)}
    </Text>
  ) : null;
}

const FormScrollView = withUniwind(KeyboardAwareScrollView);

const MarkedAnimatedScrollView = forwardRef<
  Animated.ScrollView,
  ComponentProps<typeof Animated.ScrollView>
>(function MarkedAnimatedScrollView(props, ref) {
  return (
    <NativeScrollViewMarker style={{ flex: 1 }}>
      <Animated.ScrollView ref={ref} {...props} />
    </NativeScrollViewMarker>
  );
});

function KeyboardAwareFormScrollView(props: ScrollViewProps) {
  const screenProps = useScreenScrollViewProps(props);
  return (
    <FormScrollView
      {...screenProps}
      // Leave room for the submit action below the focused input.
      bottomOffset={80}
      {...(Platform.OS === "ios" ? { ScrollViewComponent: MarkedAnimatedScrollView } : {})}
    />
  );
}

export function WsConnectFormScrollView({
  fixedFooter = false,
  ...props
}: ScrollViewProps & { readonly fixedFooter?: boolean }) {
  const formProps: ScrollViewProps = {
    keyboardDismissMode: Platform.OS === "ios" ? "interactive" : "on-drag",
    keyboardShouldPersistTaps: "handled",
    ...props,
  };
  return fixedFooter ? (
    <ScreenScrollView {...formProps} />
  ) : (
    <KeyboardAwareFormScrollView {...formProps} />
  );
}

export function WsConnectSheet({
  title,
  onClose,
  children,
  coverContents = false,
  footer,
}: {
  readonly title: string;
  readonly onClose: () => void;
  readonly children: ReactNode;
  readonly coverContents?: boolean;
  readonly footer?: ReactNode;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  return (
    <Modal
      animationType="slide"
      presentationStyle={Platform.OS === "ios" ? "pageSheet" : "fullScreen"}
      onRequestClose={onClose}
      onDismiss={onClose}
    >
      <KeyboardAvoidingView
        enabled={Boolean(footer)}
        automaticOffset
        behavior="padding"
        className="flex-1 bg-screen"
      >
        {/* The folded iPhone Duo shows its clock in a bar at the side of the sheet. */}
        <SafeAreaProvider style={{ flex: 1 }}>
          <SafeAreaView edges={["left", "right"]} style={{ flex: 1 }}>
            <View
              className="flex-1"
              accessibilityViewIsModal
              style={{ paddingTop: Platform.OS === "android" ? insets.top : 0 }}
            >
              <SheetHeader presentation="inline" title={title} onClose={onClose} />
              <WsConnectFormScrollView
                fixedFooter={Boolean(footer)}
                className="flex-1"
                contentContainerClassName="gap-3 px-5 pt-2"
                contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 20) }}
              >
                {coverContents ? (
                  <Text className="text-sm text-foreground-muted">
                    {gt("Hidden while the app is inactive.")}
                  </Text>
                ) : (
                  children
                )}
              </WsConnectFormScrollView>
              {!coverContents && footer ? (
                <View
                  className="border-t border-border-subtle px-5 pt-3"
                  style={{ paddingBottom: Math.max(insets.bottom, 12) }}
                >
                  {footer}
                </View>
              ) : null}
            </View>
          </SafeAreaView>
        </SafeAreaProvider>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const pageSize = 20;
export function useWsConnectIssue() {
  const [issue, setIssue] = useState<WsConnectSettingsIssue | null>(null);
  const seconds = wsConnectWaitSeconds(issue);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Clear the wait when the relay's Retry-After window ends.
  useEffect(
    () =>
      scheduleWsConnectWait(seconds, () =>
        setIssue((current) => (current === issue ? null : current)),
      ),
    [issue, seconds],
  );
  return { issue, setIssue, waiting: seconds !== undefined };
}

export function useWsConnectRequest() {
  const [busy, setBusy] = useState(false);
  const { issue, setIssue } = useWsConnectIssue();
  const inFlight = useRef(false);

  async function run<A>(operation: () => Promise<WsConnectSettingsResult<A>>) {
    if (inFlight.current) return { status: "stale" } as const;
    inFlight.current = true;
    setBusy(true);
    setIssue(null);
    const result = await operation();
    inFlight.current = false;
    setBusy(false);
    if (result.status === "error") setIssue(result.issue);
    return result;
  }

  return { busy, issue, run };
}

export function WsConnectSection({
  title,
  actions,
  children,
}: {
  readonly title: string;
  readonly actions?: ReactNode;
  readonly children?: ReactNode;
}) {
  return (
    <View className="gap-3 border-t border-border-subtle pt-4">
      <Text accessibilityRole="header" className="text-sm font-t3-semibold">
        {title}
      </Text>
      {actions ? <WsConnectActions>{actions}</WsConnectActions> : null}
      {children}
    </View>
  );
}

export function WsConnectActions({ children }: { readonly children: ReactNode }) {
  return <View className="flex-row flex-wrap items-start gap-2">{children}</View>;
}

export function WsConnectRow({ children }: { readonly children: ReactNode }) {
  return <View className="gap-2 border-b border-border-subtle pb-3">{children}</View>;
}

export function WsConnectPagedList<Item>({
  items,
  renderItem,
}: {
  readonly items: readonly Item[];
  readonly renderItem: (item: Item) => ReactNode;
}) {
  const gt = useGT();
  const [visible, setVisible] = useState(pageSize);
  return (
    <View className="gap-3">
      {items.slice(0, visible).map(renderItem)}
      {visible < items.length ? (
        <Button
          size="compact"
          label={gt("Load more")}
          onPress={() => setVisible(visible + pageSize)}
        />
      ) : null}
    </View>
  );
}

export function WsConnectField({
  label,
  ...props
}: ComponentProps<typeof AppTextInput> & { readonly label: string }) {
  return (
    <View className="gap-1">
      <Text className="text-sm">{label}</Text>
      <AppTextInput accessibilityLabel={label} {...props} />
    </View>
  );
}

export function WsConnectConfirmButton({
  label,
  ariaLabel,
  title,
  description,
  disabled,
  reason,
  onConfirm,
}: {
  readonly label: string;
  readonly ariaLabel?: string;
  readonly title: string;
  readonly description: string;
  readonly disabled: boolean;
  readonly reason?: string | undefined;
  readonly onConfirm: () => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        size="compact"
        label={label}
        accessibilityLabel={ariaLabel}
        disabled={disabled}
        {...(reason && { accessibilityHint: reason })}
        onPress={() => setOpen(true)}
      />
      {open ? (
        <WsConnectSheet title={title} onClose={() => setOpen(false)}>
          <Text className="text-sm text-foreground-muted">{description}</Text>
          <WsConnectActions>
            <Button label={gt("Cancel")} onPress={() => setOpen(false)} />
            <Button
              tone="danger"
              label={label}
              onPress={() => {
                setOpen(false);
                onConfirm();
              }}
            />
          </WsConnectActions>
        </WsConnectSheet>
      ) : null}
    </>
  );
}

export function WsConnectDisplayNameAction({
  account,
  disabled,
  onSubmit,
}: {
  readonly account: WsConnectAccountIdentity;
  readonly disabled: boolean;
  readonly onSubmit: (value: string) => Promise<WsConnectSettingsResult<unknown>>;
}) {
  const gt = useGT();
  const title = gt("Edit display name for {account}", {
    account: formatWsConnectAccountLabel(account),
  });
  return (
    <WsConnectTextAction
      label={gt("Edit display name")}
      ariaLabel={title}
      title={title}
      field={gt("Display name")}
      submitLabel={gt("Save")}
      description={gt("Leave blank to remove the display name.")}
      initialValue={account.displayName ?? ""}
      maxLength={WS_CONNECT_DISPLAY_NAME_MAX_LENGTH}
      allowEmpty
      disabled={disabled}
      onSubmit={onSubmit}
    />
  );
}

export function WsConnectTextAction({
  label,
  ariaLabel,
  submitLabel = label,
  allowEmpty = false,
  title,
  field,
  initialValue = "",
  maxLength,
  description,
  disabled,
  onSubmit,
}: {
  readonly label: string;
  readonly ariaLabel?: string;
  readonly submitLabel?: string;
  readonly allowEmpty?: boolean;
  readonly title: string;
  readonly field: string;
  readonly initialValue?: string;
  readonly maxLength: number;
  readonly description?: string;
  readonly disabled: boolean;
  readonly onSubmit: (value: string) => Promise<WsConnectSettingsResult<unknown>>;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        size="compact"
        label={label}
        accessibilityLabel={ariaLabel}
        disabled={disabled}
        onPress={() => setOpen(true)}
      />
      {open ? (
        <WsConnectSheet title={title} onClose={() => setOpen(false)}>
          <WsConnectTextForm
            label={submitLabel}
            allowEmpty={allowEmpty}
            field={field}
            initialValue={initialValue}
            maxLength={maxLength}
            description={description}
            onSubmit={onSubmit}
            onDone={() => setOpen(false)}
          />
        </WsConnectSheet>
      ) : null}
    </>
  );
}

export function WsConnectTextForm({
  label,
  allowEmpty = false,
  field,
  initialValue = "",
  maxLength,
  description,
  onSubmit,
  onDone,
}: {
  readonly label: string;
  readonly allowEmpty?: boolean;
  readonly field: string;
  readonly initialValue?: string;
  readonly maxLength: number;
  readonly description?: string | undefined;
  readonly onSubmit: (value: string) => Promise<WsConnectSettingsResult<unknown>>;
  readonly onDone: () => void;
}) {
  const [value, setValue] = useState(initialValue);
  const { busy, issue, run } = useWsConnectRequest();
  async function submit() {
    const submittedValue = allowEmpty ? value : value.trim();
    if (!allowEmpty && !submittedValue) return;
    const result = await run(() => onSubmit(submittedValue));
    if (result.status === "ok") onDone();
  }
  return (
    <>
      <WsConnectField
        label={field}
        value={value}
        autoComplete="off"
        autoCapitalize="none"
        autoCorrect={false}
        editable={!busy}
        maxLength={maxLength}
        onChangeText={setValue}
        onSubmitEditing={() => void submit()}
      />
      {description ? <Text className="text-sm text-foreground-muted">{description}</Text> : null}
      <WsConnectIssueMessage issue={issue} />
      <Button
        tone="primary"
        label={label}
        disabled={!allowEmpty && !value.trim()}
        loading={busy}
        onPress={() => void submit()}
      />
    </>
  );
}

export function useWsConnectCursorList<Item>() {
  const [page, setPage] = useState<{
    readonly items: readonly Item[];
    readonly cursor: string | null;
  } | null>(null);
  const { busy, issue, run } = useWsConnectRequest();

  async function load<Payload extends { readonly nextCursor: string | null }>(
    read: (cursor?: string) => Promise<WsConnectSettingsResult<Payload>>,
    items: (value: Payload) => readonly Item[],
    more: boolean,
  ) {
    if (more && !page?.cursor) return;
    const result = await run(() => read(more ? (page?.cursor ?? undefined) : undefined));
    if (result.status === "ok") {
      setPage({
        items: [...(more ? (page?.items ?? []) : []), ...items(result.value)],
        cursor: result.value.nextCursor,
      });
    } else if (result.status === "error") {
      const reset = wsConnectCursorReset(result.issue, more);
      if (reset === "page") setPage(null);
      if (reset === "cursor") setPage((current) => (current ? { ...current, cursor: null } : null));
    }
  }

  function updateItems(update: (items: readonly Item[]) => readonly Item[]) {
    setPage((old) => (old ? { ...old, items: update(old.items) } : old));
  }

  return {
    items: page?.items,
    cursor: page?.cursor,
    busy,
    issue,
    load,
    updateItems,
    clear: () => setPage(null),
  };
}
