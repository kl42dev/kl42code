import { checkoutLockAction } from "@t3tools/client-runtime/state/libraryCheckout";
import { canCommitLibrarySelection } from "@t3tools/client-runtime/state/libraryWorkflow";
import type {
  SkillsDetail,
  SkillsManagerAdapter,
  SkillsManagerSnapshot,
} from "@t3tools/client-runtime/state/skillsManager";
import {
  describeThreadInstruction,
  describeThreadInstructionsSource,
  formatThreadInstructionSize,
  keyedThreadInstructions,
  summarizeThreadInstructions,
} from "@t3tools/client-runtime/thread-instructions";
import type {
  EnvironmentId,
  ProviderDriverKind,
  ThreadInstructionSection,
} from "@t3tools/contracts";
import type { LibrarySelectionEntry } from "@t3tools/contracts/library";
import { useGT, useLocale, useMessages } from "gt-react-native";
import { useState } from "react";
import { Alert, Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Sheet } from "../../components/ui/Sheet";
import { useHardwareBack } from "../../lib/backHandler";
import { useEnvironments } from "../../state/environments";
import { ThreadT3InstructionDetail } from "../threads/ThreadT3Instructions";
import { badgeLabel, formatSkillsError, pinScopeLabel, type GtFn } from "./skillsLabels";
import { SkillsPackageToolsView } from "./SkillsPackageToolsView";

function detailTitle(detail: SkillsDetail, gt: GtFn): string {
  switch (detail.kind) {
    case "loading":
      return gt("Loading");
    case "error":
      return gt("Unavailable");
    case "inventory":
      return detail.row.name;
    case "pins":
      return pinScopeLabel(detail.scope, detail.driver, gt);
    case "connect":
      return detail.row.name;
    case "instructions":
      return gt("T3 instructions");
    case "local":
      return detail.revision.summary.name ?? detail.ref.packageId;
    case "checkout":
      return detail.registered ? gt("Registered checkout") : gt("Checkout pin");
    case "package":
      return gt("Package tools");
    case "pull":
      return gt("Review pull");
    case "publish":
      return gt("Review publish");
  }
}

export function SkillsDetailSheet(props: {
  readonly adapter: SkillsManagerAdapter;
  readonly snapshot: SkillsManagerSnapshot;
  readonly onOpenLabs?: (() => void) | undefined;
}) {
  const { adapter, snapshot, onOpenLabs } = props;
  const detail = snapshot.detail;
  const open = detail !== null || snapshot.packageTools;
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const inventoryKey =
    detail?.kind === "inventory" ? `${detail.row.id}:${detail.binding?.revision ?? ""}` : null;
  const [dirtyInventoryKey, setDirtyInventoryKey] = useState<string | null>(null);
  const hasUnsavedEdits = inventoryKey !== null && dirtyInventoryKey === inventoryKey;

  const close = () =>
    detail === null || detail.kind === "package"
      ? adapter.closePackageTools()
      : adapter.closeDetail();

  const requestClose = () => {
    if (!hasUnsavedEdits) {
      close();
      return;
    }
    Alert.alert(
      gt("Discard unsaved changes?"),
      gt("Your edits to this skill have not been saved."),
      [
        { text: gt("Keep editing"), style: "cancel" },
        {
          text: gt("Discard"),
          style: "destructive",
          onPress: () => {
            setDirtyInventoryKey(null);
            close();
          },
        },
      ],
    );
  };

  useHardwareBack(open, () => {
    requestClose();
    return true;
  });

  if (!open) return null;

  return (
    <Sheet
      title={detail ? detailTitle(detail, gt) : gt("Package tools")}
      dismissDisabled={hasUnsavedEdits}
      onClose={requestClose}
    >
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        className="flex-1"
        contentContainerClassName="gap-3.5 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 20) + 20 }}
      >
        {detail === null ? (
          <SkillsPackageToolsView adapter={adapter} snapshot={snapshot} />
        ) : detail.kind === "loading" ? (
          <View className="items-center gap-3 py-8">
            <AppActivityIndicator />
            <Text accessibilityLiveRegion="polite" className="text-sm text-foreground-muted">
              {gt("Loading details…")}
            </Text>
          </View>
        ) : detail.kind === "error" ? (
          <View className="gap-3">
            <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
              {formatSkillsError(detail.reason, gt)}
            </Text>
            <Button size="compact" tone="secondary" label={gt("Close")} onPress={close} />
          </View>
        ) : detail.kind === "inventory" ? (
          <InventoryDetailView
            key={inventoryKey}
            adapter={adapter}
            snapshot={snapshot}
            detail={detail}
            onDirtyChange={(dirty) => setDirtyInventoryKey(dirty ? inventoryKey : null)}
          />
        ) : detail.kind === "pins" ? (
          <PinsDetailView
            key={`${detail.scope}:${detail.driver ?? ""}`}
            adapter={adapter}
            snapshot={snapshot}
            detail={detail}
            onOpenLabs={onOpenLabs}
          />
        ) : detail.kind === "connect" ? (
          <ConnectDetailView
            key={`${detail.row.id}:${detail.action?.source.scope ?? "pick"}`}
            adapter={adapter}
            snapshot={snapshot}
            detail={detail}
          />
        ) : detail.kind === "instructions" ? (
          <InstructionsDetailView key={detail.value.source} detail={detail} />
        ) : detail.kind === "local" ? (
          <LocalDetailView
            key={`${detail.ref.packageId}:${detail.ref.revisionId}`}
            adapter={adapter}
            snapshot={snapshot}
            detail={detail}
          />
        ) : detail.kind === "checkout" ? (
          <CheckoutDetailView
            key={`${detail.registered ? "reg" : "wt"}:${detail.path}`}
            adapter={adapter}
            snapshot={snapshot}
            detail={detail}
          />
        ) : detail.kind === "package" ? (
          <SkillsPackageToolsView adapter={adapter} snapshot={snapshot} detail={detail} />
        ) : detail.kind === "pull" ? (
          <PullReviewView
            key={detail.review.reviewId}
            adapter={adapter}
            snapshot={snapshot}
            detail={detail}
            onCancel={close}
          />
        ) : (
          <PublishReviewView
            key={detail.review.reviewId}
            adapter={adapter}
            snapshot={snapshot}
            detail={detail}
            onCancel={close}
          />
        )}
      </ScrollView>
    </Sheet>
  );
}

function ReviewFilePaths(props: { readonly files: readonly { readonly path: string }[] }) {
  if (props.files.length === 0) return null;
  return (
    <View className="gap-1 rounded-xl border border-border bg-card p-3">
      {props.files.map((file) => (
        <Text key={file.path} selectable className="font-mono text-xs text-foreground-muted">
          {file.path}
        </Text>
      ))}
    </View>
  );
}

function InventoryDetailView(props: {
  readonly adapter: SkillsManagerAdapter;
  readonly snapshot: SkillsManagerSnapshot;
  readonly detail: Extract<SkillsDetail, { readonly kind: "inventory" }>;
  readonly onDirtyChange: (dirty: boolean) => void;
}) {
  const { adapter, snapshot, detail, onDirtyChange } = props;
  const gt = useGT();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(detail.content ?? "");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const originalContent = detail.content ?? "";

  const canSave = snapshot.permissions.saveFile && !snapshot.busy;
  const canDelete = snapshot.permissions.deleteFile && !snapshot.busy;
  const saveHint = !detail.binding
    ? gt("This skill is read-only or has no editable file binding.")
    : !snapshot.permissions.saveFile
      ? gt("Filesystem write permission is required to edit this file.")
      : undefined;
  const deleteHint = !detail.binding
    ? gt("This skill cannot be deleted here.")
    : !snapshot.permissions.deleteFile
      ? gt("Filesystem write permission is required to delete this file.")
      : undefined;

  const handleSave = async () => {
    setError(null);
    setNotice(null);
    const res = await adapter.saveFile(draft);
    if (res.ok) {
      setEditing(false);
      onDirtyChange(false);
      setNotice(gt("Saved skill file."));
    } else setError(formatSkillsError(res.error, gt));
  };

  const handleCancelEdit = () => {
    if (draft === originalContent) {
      setEditing(false);
      onDirtyChange(false);
      return;
    }
    Alert.alert(
      gt("Discard unsaved changes?"),
      gt("Your edits to this skill have not been saved."),
      [
        { text: gt("Keep editing"), style: "cancel" },
        {
          text: gt("Discard"),
          style: "destructive",
          onPress: () => {
            setEditing(false);
            setDraft(originalContent);
            onDirtyChange(false);
          },
        },
      ],
    );
  };

  const handleDelete = async (driver?: ProviderDriverKind) => {
    setError(null);
    setNotice(null);
    const res = await adapter.deleteFile(driver);
    setConfirmDelete(false);
    if (!res.ok) return setError(formatSkillsError(res.error, gt));
    setNotice(
      res.value.pinError
        ? gt("Deleted file on disk, but pins were not updated ({reason}).", {
            reason: formatSkillsError(res.value.pinError, gt),
          })
        : gt("Deleted skill file."),
    );
  };

  return (
    <View className="gap-3">
      <View className="flex-row flex-wrap gap-1.5">
        {detail.row.badges.map((badge) => (
          <View key={badge} className="rounded-full bg-secondary px-2.5 py-0.5">
            <Text className="text-xs text-secondary-foreground">{badgeLabel(badge, gt)}</Text>
          </View>
        ))}
      </View>
      {detail.truncated ? (
        <Text accessibilityRole="alert" className="text-xs text-warning-foreground">
          {gt("Preview truncated at 128 KiB. Editing is disabled.")}
        </Text>
      ) : null}
      {detail.validUtf8 === false ? (
        <Text accessibilityRole="alert" className="text-xs text-warning-foreground">
          {gt("File contains invalid UTF-8 bytes. Editing is disabled.")}
        </Text>
      ) : null}
      {error ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {error}
        </Text>
      ) : null}
      {notice ? (
        <Text accessibilityLiveRegion="polite" className="text-sm text-foreground-muted">
          {notice}
        </Text>
      ) : null}
      {detail.observations?.length ? (
        <View className="gap-2 rounded-xl border border-border bg-card p-3">
          <Text className="text-xs font-t3-semibold text-foreground">{gt("Observations")}</Text>
          {detail.observations.map((obs) => (
            <View
              key={`${obs.instanceId}:${obs.nativeName}:${obs.listingOrder}`}
              className="gap-0.5"
            >
              <Text className="text-xs font-t3-medium text-foreground">
                {obs.instanceId} ({obs.driver}) · {obs.nativeName} · {obs.resolution}
              </Text>
              <Text className="text-xs text-foreground-muted">
                {badgeLabel(obs.provenance, gt)}
                {obs.pinKey ? ` · ${gt("Pin key: {key}", { key: obs.pinKey })}` : ""}
                {obs.deliveryChannels.length > 0 ? ` · ${obs.deliveryChannels.join(", ")}` : ""}
                {obs.disabledReason ? ` · ${obs.disabledReason}` : ""}
              </Text>
            </View>
          ))}
        </View>
      ) : null}
      {editing ? (
        <View className="gap-3">
          <AppTextInput
            accessibilityLabel={gt("Skill file content")}
            multiline
            value={draft}
            onChangeText={(next) => {
              setDraft(next);
              onDirtyChange(next !== originalContent);
            }}
            autoCapitalize="none"
            autoCorrect={false}
            className="min-h-40 rounded-xl border border-border bg-card p-3 font-mono text-xs text-foreground"
          />
          <View className="flex-row flex-wrap gap-2">
            <Button
              size="compact"
              tone="primary"
              disabled={!canSave}
              accessibilityHint={saveHint}
              label={gt("Save")}
              onPress={() => void handleSave()}
            />
            <Button
              size="compact"
              tone="text"
              disabled={snapshot.busy}
              label={gt("Cancel")}
              onPress={handleCancelEdit}
            />
          </View>
        </View>
      ) : detail.content !== null ? (
        <View className="rounded-xl border border-border bg-card p-3">
          <Text selectable className="font-mono text-xs text-foreground">
            {detail.content}
          </Text>
        </View>
      ) : (
        <Text className="text-sm text-foreground-muted">
          {detail.status === "held"
            ? gt("Held provider observation. File preview is unavailable.")
            : detail.status === "virtual"
              ? gt("Virtual skill entry with no editable file on disk.")
              : gt("Skill file preview is unavailable ({status}).", { status: detail.status })}
        </Text>
      )}
      {!editing ? (
        <View className="flex-row flex-wrap gap-2">
          <Button
            size="compact"
            tone="secondary"
            disabled={!canSave}
            accessibilityHint={saveHint}
            label={gt("Edit")}
            onPress={() => {
              setDraft(detail.content ?? "");
              setEditing(true);
            }}
          />
          {confirmDelete ? (
            <>
              <Button
                size="compact"
                tone="danger"
                disabled={!canDelete}
                accessibilityHint={deleteHint}
                label={gt("Confirm delete")}
                onPress={() =>
                  void handleDelete(
                    snapshot.tab === "project" &&
                      snapshot.launch.project !== null &&
                      snapshot.permissions.getProjectHarnessPins &&
                      snapshot.permissions.setProjectHarnessPins
                      ? detail.observations?.[0]?.driver
                      : undefined,
                  )
                }
              />
              <Button
                size="compact"
                tone="text"
                disabled={snapshot.busy}
                label={gt("Cancel")}
                onPress={() => setConfirmDelete(false)}
              />
            </>
          ) : (
            <Button
              size="compact"
              tone="danger"
              disabled={!canDelete}
              accessibilityHint={deleteHint}
              label={gt("Delete")}
              onPress={() => setConfirmDelete(true)}
            />
          )}
        </View>
      ) : null}
    </View>
  );
}

function PinsDetailView(props: {
  readonly adapter: SkillsManagerAdapter;
  readonly snapshot: SkillsManagerSnapshot;
  readonly detail: Extract<SkillsDetail, { readonly kind: "pins" }>;
  readonly onOpenLabs?: (() => void) | undefined;
}) {
  const { adapter, snapshot, detail, onOpenLabs } = props;
  const gt = useGT();
  const [pinInput, setPinInput] = useState("");
  const [error, setError] = useState<string | null>(null);

  const canWrite =
    detail.scope === "thread"
      ? snapshot.permissions.setActivePrompts
      : detail.scope === "driver"
        ? snapshot.permissions.setProjectHarnessPins
        : snapshot.permissions.updateSettings;
  const policyLocked = Boolean(
    detail.lockedByPolicy || (detail.scope !== "thread" && snapshot.locked),
  );
  const canAdd = canWrite && !snapshot.paused && !policyLocked && !snapshot.busy;
  const canUnpin = canWrite && !policyLocked && !snapshot.busy;
  const canReset = canWrite && detail.stored !== null && !snapshot.busy;
  const addHint = snapshot.paused
    ? gt("Active prompts are paused. Turn them on in Labs to add pins.")
    : policyLocked
      ? gt("Managed policy prevents adding pins.")
      : !canWrite
        ? gt("This connection cannot change pins in this scope.")
        : undefined;

  const submitPins = async (next: readonly string[] | null) => {
    setError(null);
    const res = await adapter.setPins(next);
    if (!res.ok) setError(formatSkillsError(res.error, gt));
    else if (next !== null) setPinInput("");
  };

  const currentList = detail.stored ?? snapshot.pins.configured;

  return (
    <View className="gap-3">
      {snapshot.paused ? (
        <View className="gap-2 rounded-xl border border-border bg-card p-3">
          <Text className="text-sm font-t3-medium text-warning-foreground">
            {gt("Active prompts are paused")}
          </Text>
          <Text className="text-xs text-foreground-muted">
            {gt(
              "Configured pins stay visible, while effective delivery is empty. You can unpin or reset overrides here.",
            )}
          </Text>
          {onOpenLabs ? (
            <Button size="compact" tone="secondary" label={gt("Open Labs")} onPress={onOpenLabs} />
          ) : null}
        </View>
      ) : null}
      {detail.lockedByPolicy || snapshot.locked ? (
        <Text accessibilityRole="alert" className="text-xs text-warning-foreground">
          {detail.lockedByPolicy?.organization
            ? gt(
                "Managed by {organization}. Adding or editing pins is locked; clearing a stored override remains available.",
                { organization: detail.lockedByPolicy.organization },
              )
            : gt("Managed policy locks these pins. Clearing a stored override remains available.")}
        </Text>
      ) : null}
      {error ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {error}
        </Text>
      ) : null}
      <Text className="text-xs text-foreground-muted">
        {detail.stored === null
          ? gt("Inheriting from the broader scope.")
          : detail.stored.length === 0
            ? gt("Explicitly off for this scope (stops inheritance).")
            : gt("{count, plural, one {{count} pinned skill} other {{count} pinned skills}}", {
                count: detail.stored.length,
              })}
      </Text>
      {currentList.map((name) => (
        <View
          key={name}
          className="flex-row items-center justify-between gap-2 rounded-xl border border-border bg-card px-3 py-2"
        >
          <Text selectable className="min-w-0 flex-1 text-sm text-foreground">
            {name}
          </Text>
          <Button
            size="compact"
            tone="secondary"
            disabled={!canUnpin}
            accessibilityLabel={gt("Unpin {name}", { name })}
            accessibilityHint={
              policyLocked
                ? gt("Managed policy locks this override; use Reset instead.")
                : undefined
            }
            label={gt("Unpin")}
            onPress={() => void submitPins(currentList.filter((item) => item !== name))}
          />
        </View>
      ))}
      <View className="flex-row items-center gap-2">
        <AppTextInput
          accessibilityLabel={gt("Add skill pin")}
          placeholder={gt("Skill name")}
          value={pinInput}
          onChangeText={setPinInput}
          editable={canAdd}
          autoCapitalize="none"
          autoCorrect={false}
          className="min-h-11 min-w-0 flex-1 rounded-xl border border-border bg-card px-3 text-base text-foreground"
        />
        <Button
          size="compact"
          tone="primary"
          disabled={!canAdd || !pinInput.trim()}
          accessibilityHint={addHint}
          label={gt("Pin")}
          onPress={() => {
            const trimmed = pinInput.trim();
            if (trimmed && !currentList.includes(trimmed))
              void submitPins([...currentList, trimmed]);
          }}
        />
      </View>
      <View className="flex-row flex-wrap gap-2">
        {detail.scope !== "environment" ? (
          <Button
            size="compact"
            tone="secondary"
            disabled={!canReset}
            accessibilityHint={
              detail.stored === null
                ? gt("Already inheriting with no stored override.")
                : !canWrite
                  ? gt("This connection cannot reset pins here.")
                  : undefined
            }
            label={gt("Reset override")}
            onPress={() => void submitPins(null)}
          />
        ) : null}
        {detail.scope !== "environment" && (detail.stored === null || detail.stored.length > 0) ? (
          <Button
            size="compact"
            tone="secondary"
            disabled={!canUnpin}
            accessibilityHint={
              policyLocked ? gt("Managed policy locks non-reset edits.") : undefined
            }
            label={gt("Turn off here")}
            onPress={() => void submitPins([])}
          />
        ) : null}
      </View>
    </View>
  );
}

function ConnectDetailView(props: {
  readonly adapter: SkillsManagerAdapter;
  readonly snapshot: SkillsManagerSnapshot;
  readonly detail: Extract<SkillsDetail, { readonly kind: "connect" }>;
}) {
  const { adapter, snapshot, detail } = props;
  const gt = useGT();
  const { environments } = useEnvironments();
  const [destination, setDestination] = useState<EnvironmentId>(snapshot.context.environmentId);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);

  const selectedChip = detail.action
    ? detail.row.chips.find((c) => c.ref.source === detail.action?.source)
    : null;
  const canRemove = selectedChip?.role === "owner" || selectedChip?.role === "admin";
  const destChoices =
    environments.length > 0
      ? environments
      : [{ environmentId: snapshot.context.environmentId, label: snapshot.context.environmentId }];

  const handlePull = async () => {
    if (!detail.action) return;
    setFeedback(null);
    const res = await adapter.previewPull(detail.action, destination);
    if (!res.ok) {
      setFeedback(
        res.error === "denied" && snapshot.busy
          ? gt("Another relay action is in progress. Wait for it to finish and try again.")
          : formatSkillsError(res.error, gt),
      );
    }
  };

  return (
    <View className="gap-3">
      {detail.row.description ? (
        <Text className="text-sm text-foreground-muted">{detail.row.description}</Text>
      ) : null}
      {feedback ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {feedback}
        </Text>
      ) : null}
      <View className="gap-2">
        <Text className="text-xs font-t3-semibold text-foreground">
          {detail.row.chips.length > 1 ? gt("Choose a source space") : gt("Source space")}
        </Text>
        {detail.row.chips.map((chip) => {
          const selected = detail.action?.source === chip.ref.source;
          return (
            <Pressable
              key={`${chip.ref.source.scope}:${chip.ref.revisionId}`}
              accessibilityRole="button"
              accessibilityState={{ selected }}
              onPress={() => adapter.openDetail(detail.row.ref, chip.ref.source)}
              className={`gap-1 rounded-xl border p-3 ${selected ? "border-foreground bg-card" : "border-border bg-card-alt"}`}
            >
              <Text className="text-sm font-t3-medium text-foreground">
                {chip.displayName}
                {chip.role ? ` · ${chip.role}` : ""}
              </Text>
              <Text selectable className="text-xs text-foreground-muted">
                {chip.ref.packageId} · {chip.ref.revisionId}
              </Text>
              <Text className="text-xs text-foreground-muted">
                {chip.publisher?.displayName || chip.publisher?.username || gt("Unknown publisher")}
                {chip.publishedAt ? ` · ${chip.publishedAt}` : ""}
              </Text>
              {chip.skillsNextCursor ? (
                <Button
                  size="compact"
                  tone="secondary"
                  disabled={snapshot.busy}
                  label={gt("Continue head")}
                  onPress={() => adapter.continueHead(chip.ref)}
                />
              ) : null}
            </Pressable>
          );
        })}
      </View>
      {detail.action ? (
        <View className="gap-3">
          {destChoices.length > 1 ? (
            <View className="gap-1.5">
              <Text className="text-xs font-t3-medium text-foreground-muted">
                {gt("Pull destination")}
              </Text>
              <View className="flex-row flex-wrap gap-2">
                {destChoices.map((env) => (
                  <Button
                    key={env.environmentId}
                    size="compact"
                    tone={destination === env.environmentId ? "contrast" : "secondary"}
                    label={env.label}
                    onPress={() => setDestination(env.environmentId)}
                  />
                ))}
              </View>
            </View>
          ) : null}
          <View className="flex-row flex-wrap gap-2">
            <Button
              size="compact"
              tone="primary"
              disabled={snapshot.busy}
              accessibilityHint={snapshot.busy ? gt("Busy with another action.") : undefined}
              label={gt("Pull revision")}
              onPress={() => void handlePull()}
            />
            <Button
              size="compact"
              tone="secondary"
              disabled={snapshot.busy}
              label={gt("Open Package tools")}
              onPress={() => adapter.openPackageTools(detail.row.ref, detail.action!.source)}
            />
            {canRemove ? (
              confirmRemove ? (
                <>
                  <Button
                    size="compact"
                    tone="danger"
                    disabled={snapshot.busy}
                    label={gt("Confirm remove")}
                    onPress={async () => {
                      setFeedback(null);
                      const res = await adapter.removeRevision(detail.action!);
                      setConfirmRemove(false);
                      if (!res.ok) setFeedback(formatSkillsError(res.error, gt));
                    }}
                  />
                  <Button
                    size="compact"
                    tone="text"
                    disabled={snapshot.busy}
                    label={gt("Cancel")}
                    onPress={() => setConfirmRemove(false)}
                  />
                </>
              ) : (
                <Button
                  size="compact"
                  tone="danger"
                  disabled={snapshot.busy}
                  label={gt("Remove revision")}
                  onPress={() => setConfirmRemove(true)}
                />
              )
            ) : null}
          </View>
        </View>
      ) : (
        <Text className="text-xs text-foreground-muted">
          {gt("Select a source space above before pulling or opening Package tools.")}
        </Text>
      )}
    </View>
  );
}

function InstructionsDetailView(props: {
  readonly detail: Extract<SkillsDetail, { readonly kind: "instructions" }>;
}) {
  const { value } = props.detail;
  const gt = useGT();
  const resolve = useMessages();
  const locale = useLocale();
  const [selected, setSelected] = useState<ThreadInstructionSection | null>(null);
  if (selected)
    return <ThreadT3InstructionDetail section={selected} onBack={() => setSelected(null)} />;

  const total = summarizeThreadInstructions(value.sections);
  const sourceText = describeThreadInstructionsSource(value.source, resolve);
  return (
    <View className="gap-3">
      <View className="gap-1">
        <Text className="text-xs font-t3-medium text-foreground">
          {value.driver} ·{" "}
          {gt("{count, plural, one {{count} section} other {{count} sections}} · {size}", {
            count: total.count,
            size: formatThreadInstructionSize(total.utf8Bytes, locale, resolve),
          })}
        </Text>
        {sourceText ? <Text className="text-xs text-foreground-muted">{sourceText}</Text> : null}
      </View>
      {value.sections.length === 0 ? (
        <Text className="text-sm text-foreground-muted">
          {gt("No T3 instructions for this thread.")}
        </Text>
      ) : (
        keyedThreadInstructions(value.sections).map(({ key, section }) => {
          const { name, primaryReason, size } = describeThreadInstruction(section, resolve, locale);
          return (
            <Pressable
              key={key}
              accessibilityRole="button"
              onPress={() => setSelected(section)}
              className="min-h-11 flex-row items-center justify-between gap-2 rounded-xl border border-border bg-card px-3.5 py-2.5 active:opacity-70"
            >
              <View className="min-w-0 flex-1 gap-0.5">
                <Text className="text-sm font-t3-medium text-foreground">{name}</Text>
                {primaryReason ? (
                  <Text className="text-xs text-foreground-muted">{primaryReason}</Text>
                ) : null}
              </View>
              <Text className="shrink-0 text-xs text-foreground-muted">{size}</Text>
            </Pressable>
          );
        })
      )}
    </View>
  );
}

function LocalDetailView(props: {
  readonly adapter: SkillsManagerAdapter;
  readonly snapshot: SkillsManagerSnapshot;
  readonly detail: Extract<SkillsDetail, { readonly kind: "local" }>;
}) {
  const { adapter, snapshot, detail } = props;
  const gt = useGT();
  const [feedback, setFeedback] = useState<string | null>(null);
  const { summary } = detail.revision;
  const isSelected = Boolean(
    detail.selection?.entries.some(
      (e) => e.packageId === detail.ref.packageId && e.revisionId === detail.ref.revisionId,
    ),
  );
  const canPreviewSelection = Boolean(
    detail.selection && snapshot.permissions.previewSelection && !snapshot.busy,
  );
  const canCommit = Boolean(
    detail.review &&
    snapshot.permissions.commitSelection &&
    canCommitLibrarySelection(detail.review.preview) &&
    !snapshot.busy,
  );
  const publishTargets = snapshot.teams
    .filter((team) => team.status === "ready")
    .map((team) => ({
      ref: team.ref,
      label: team.ref.scope === "private" ? gt("Personal") : team.displayName,
    }));

  const toggleSelection = async () => {
    if (!detail.selection) return;
    setFeedback(null);
    const next: LibrarySelectionEntry[] = isSelected
      ? detail.selection.entries.filter(
          (e) => !(e.packageId === detail.ref.packageId && e.revisionId === detail.ref.revisionId),
        )
      : [
          ...detail.selection.entries,
          { packageId: detail.ref.packageId, revisionId: detail.ref.revisionId },
        ];
    const res = await adapter.previewSelection(next);
    if (!res.ok) setFeedback(formatSkillsError(res.error, gt));
  };

  return (
    <View className="gap-3">
      <View className="gap-1">
        <Text selectable className="text-xs text-foreground-muted">
          {summary.packageId}
          {summary.version ? ` · ${summary.version}` : ""}
        </Text>
        <Text selectable className="text-xs text-foreground-muted">
          {summary.revisionId}
        </Text>
        <Text className="text-xs text-foreground-muted">
          {gt("{components} components · {files} files · {bytes} B", {
            components: String(summary.componentCount),
            files: String(summary.fileCount),
            bytes: String(summary.totalBytes),
          })}
        </Text>
      </View>
      {feedback ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {feedback}
        </Text>
      ) : null}
      {detail.revision.components.length > 0 ? (
        <View className="gap-1 rounded-xl border border-border bg-card p-3">
          <Text className="text-xs font-t3-semibold text-foreground">{gt("Components")}</Text>
          {detail.revision.components.map((c) => (
            <Text key={c.id} selectable className="text-xs text-foreground-muted">
              {c.exposedName || c.id} · {c.kind}
            </Text>
          ))}
        </View>
      ) : null}
      <View className="gap-2 rounded-xl border border-border bg-card p-3">
        <Text className="text-xs font-t3-semibold text-foreground">{gt("Project selection")}</Text>
        <Text className="text-xs text-foreground-muted">
          {detail.selection
            ? isSelected
              ? gt("Selected for this project (generation {generation}).", {
                  generation: String(detail.selection.generation),
                })
              : gt("Not selected for this project (generation {generation}).", {
                  generation: String(detail.selection.generation),
                })
            : gt("Project selection is unavailable in this scope.")}
        </Text>
        <View className="flex-row flex-wrap gap-2">
          <Button
            size="compact"
            tone="secondary"
            disabled={!canPreviewSelection}
            accessibilityHint={
              !detail.selection
                ? gt("Open a concrete project to change selection.")
                : !snapshot.permissions.previewSelection
                  ? gt("This connection cannot preview project selections.")
                  : undefined
            }
            label={isSelected ? gt("Preview removal") : gt("Preview selection")}
            onPress={() => void toggleSelection()}
          />
          {detail.review ? (
            <Button
              size="compact"
              tone="primary"
              disabled={!canCommit}
              accessibilityHint={
                !canCommitLibrarySelection(detail.review.preview)
                  ? gt("Resolve selection conflicts before saving.")
                  : !snapshot.permissions.commitSelection
                    ? gt("Settings write permission is required to save selection.")
                    : undefined
              }
              label={gt("Save selection")}
              onPress={async () => {
                setFeedback(null);
                const res = await adapter.commitSelection();
                if (!res.ok) setFeedback(formatSkillsError(res.error, gt));
              }}
            />
          ) : null}
        </View>
      </View>
      <View className="gap-2 rounded-xl border border-border bg-card p-3">
        <Text className="text-xs font-t3-semibold text-foreground">{gt("Checkout lock")}</Text>
        <Text className="text-xs text-foreground-muted">
          {detail.checkout
            ? gt("Status: {status} · Applies: {applies}", {
                status: detail.checkout.status,
                applies: detail.checkout.applies,
              })
            : gt("Checkout lock status is unknown on this server or scope.")}
        </Text>
        {snapshot.launch.project ? (
          <Button
            size="compact"
            tone="secondary"
            disabled={snapshot.busy || !snapshot.permissions.inspectCheckout}
            label={gt("Inspect checkout")}
            onPress={() => void adapter.openCheckout(false)}
          />
        ) : null}
      </View>
      <View className="flex-row flex-wrap gap-2">
        <Button
          size="compact"
          tone="secondary"
          disabled={snapshot.busy}
          label={gt("Open Package tools")}
          onPress={() => adapter.openPackageTools(detail.ref)}
        />
        {publishTargets.map((target) => (
          <Button
            key={target.ref.scope}
            size="compact"
            tone="secondary"
            disabled={snapshot.busy || !snapshot.permissions.previewExport}
            accessibilityHint={
              !snapshot.permissions.previewExport
                ? gt("Exporting revisions requires filesystem read permission.")
                : undefined
            }
            label={gt("Publish to {space}", { space: target.label })}
            onPress={async () => {
              setFeedback(null);
              const res = await adapter.previewPublish(detail.ref, target.ref);
              if (!res.ok) {
                setFeedback(
                  res.error === "denied" && snapshot.busy
                    ? gt(
                        "Another relay action is in progress. Wait for it to finish and try again.",
                      )
                    : formatSkillsError(res.error, gt),
                );
              }
            }}
          />
        ))}
      </View>
    </View>
  );
}

function CheckoutDetailView(props: {
  readonly adapter: SkillsManagerAdapter;
  readonly snapshot: SkillsManagerSnapshot;
  readonly detail: Extract<SkillsDetail, { readonly kind: "checkout" }>;
}) {
  const { adapter, snapshot, detail } = props;
  const gt = useGT();
  const [error, setError] = useState<string | null>(null);
  const action = checkoutLockAction(detail.pin);
  const canWrite = snapshot.permissions.writeLock && !snapshot.busy;
  const writeHint = !detail.registered
    ? gt(
        "Worktree checkouts are read-only here. Write the lock from Registered checkout in Package tools.",
      )
    : !snapshot.packageTools
      ? gt("Open Registered checkout from Package tools to write the lock.")
      : !action
        ? gt("No checkout lock write is needed for the current status.")
        : !snapshot.permissions.writeLock
          ? gt("Writing the checkout lock requires filesystem and settings write permissions.")
          : undefined;

  return (
    <View className="gap-3">
      <View className="gap-1">
        <Text className="text-xs font-t3-semibold text-foreground">
          {detail.registered ? gt("Registered checkout") : gt("Active checkout (read-only)")}
        </Text>
        <Text selectable className="text-xs text-foreground-muted">
          {detail.path}
        </Text>
      </View>
      {error ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {error}
        </Text>
      ) : null}
      {detail.pin ? (
        <View className="gap-1 rounded-xl border border-border bg-card p-3">
          <Text className="text-sm font-t3-medium text-foreground">
            {gt("Status: {status}", { status: detail.pin.status })}
          </Text>
          <Text className="text-xs text-foreground-muted">
            {gt("Applies: {applies}", { applies: detail.pin.applies })}
            {detail.pin.checkoutState ? ` · ${detail.pin.checkoutState}` : ""}
          </Text>
          {detail.pin.selectionDigest ? (
            <Text selectable className="text-xs text-foreground-muted">
              {detail.pin.selectionDigest}
            </Text>
          ) : null}
        </View>
      ) : (
        <Text className="text-sm text-foreground-muted">
          {gt("Checkout lock status is unknown.")}
        </Text>
      )}
      <View className="flex-row flex-wrap gap-2">
        <Button
          size="compact"
          tone="primary"
          disabled={!canWrite}
          accessibilityHint={writeHint}
          label={action === "regenerate" ? gt("Regenerate lock") : gt("Write lock")}
          onPress={async () => {
            setError(null);
            const res = await adapter.writeLock();
            if (!res.ok) setError(formatSkillsError(res.error, gt));
          }}
        />
        {!detail.registered ? (
          <Button
            size="compact"
            tone="secondary"
            disabled={snapshot.busy}
            label={gt("Open Package tools")}
            onPress={() => adapter.openPackageTools()}
          />
        ) : null}
      </View>
    </View>
  );
}

function PullReviewView(props: {
  readonly adapter: SkillsManagerAdapter;
  readonly snapshot: SkillsManagerSnapshot;
  readonly detail: Extract<SkillsDetail, { readonly kind: "pull" }>;
  readonly onCancel: () => void;
}) {
  const { adapter, snapshot, detail, onCancel } = props;
  const gt = useGT();
  const [error, setError] = useState<string | null>(null);
  const { review } = detail;
  const canConfirm = snapshot.permissions.confirmPull && !snapshot.busy;

  return (
    <View className="gap-3">
      <View className="gap-1">
        <Text className="text-sm font-t3-semibold text-foreground">
          {review.summary.name ?? review.summary.packageId}
          {review.summary.version ? ` · ${review.summary.version}` : ""}
        </Text>
        <Text selectable className="text-xs text-foreground-muted">
          {review.summary.packageId} · {review.summary.revisionId}
        </Text>
        <Text selectable className="text-xs text-foreground-muted">
          {gt("Destination: {destination}", { destination: detail.destination })}
        </Text>
        <Text className="text-xs text-foreground-muted">
          {gt("{files} files · {bytes} B", {
            files: String(review.files.length),
            bytes: String(review.totalBytes),
          })}
        </Text>
      </View>
      <Text className="text-xs text-foreground-muted">
        {gt(
          "Confirming verifies relay access and imports this exact revision into the destination environment's Local Library.",
        )}
      </Text>
      {error ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {error}
        </Text>
      ) : null}
      <ReviewFilePaths files={review.files} />
      <View className="flex-row flex-wrap gap-2">
        <Button
          size="compact"
          tone="primary"
          disabled={!canConfirm}
          accessibilityHint={
            !snapshot.permissions.confirmPull
              ? gt("Destination environment cannot import this revision.")
              : snapshot.busy
                ? gt("Busy confirming action.")
                : undefined
          }
          label={gt("Confirm pull")}
          onPress={async () => {
            setError(null);
            const res = await adapter.confirmRelayReview();
            if (!res.ok) setError(formatSkillsError(res.error, gt));
          }}
        />
        <Button size="compact" tone="text" label={gt("Dismiss")} onPress={onCancel} />
      </View>
    </View>
  );
}

function PublishReviewView(props: {
  readonly adapter: SkillsManagerAdapter;
  readonly snapshot: SkillsManagerSnapshot;
  readonly detail: Extract<SkillsDetail, { readonly kind: "publish" }>;
  readonly onCancel: () => void;
}) {
  const { adapter, snapshot, detail, onCancel } = props;
  const gt = useGT();
  const [error, setError] = useState<string | null>(null);
  const { review } = detail;
  const canConfirm = snapshot.permissions.confirmPublish && !review.tooLarge && !snapshot.busy;

  return (
    <View className="gap-3">
      <View className="gap-1">
        <Text selectable className="text-sm font-t3-semibold text-foreground">
          {review.packageId}
        </Text>
        <Text selectable className="text-xs text-foreground-muted">
          {review.revisionId}
        </Text>
        <Text selectable className="text-xs text-foreground-muted">
          {gt("Source: {source} · Space: {space}", {
            source: review.environmentId,
            space: review.destination.scope,
          })}
        </Text>
        <Text className="text-xs text-foreground-muted">
          {gt("{files} files · {bytes} B", {
            files: String(review.files.length),
            bytes: String(review.totalBytes),
          })}
        </Text>
      </View>
      {review.tooLarge ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {gt("This revision is too large to publish to Connect.")}
        </Text>
      ) : (
        <Text className="text-xs text-foreground-muted">
          {gt("Review files before publishing this exact revision to Connect.")}
        </Text>
      )}
      {error ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {error}
        </Text>
      ) : null}
      <ReviewFilePaths files={review.files} />
      <View className="flex-row flex-wrap gap-2">
        <Button
          size="compact"
          tone="primary"
          disabled={!canConfirm}
          accessibilityHint={
            review.tooLarge
              ? gt("Revision exceeds Connect registry size limits.")
              : !snapshot.permissions.confirmPublish
                ? gt("This connection cannot export and publish this revision.")
                : undefined
          }
          label={gt("Confirm publish")}
          onPress={async () => {
            setError(null);
            const res = await adapter.confirmRelayReview();
            if (!res.ok) setError(formatSkillsError(res.error, gt));
          }}
        />
        <Button size="compact" tone="text" label={gt("Dismiss")} onPress={onCancel} />
      </View>
    </View>
  );
}
