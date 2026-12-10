import { useNavigation } from "@react-navigation/native";
import type {
  SkillsDraftTarget,
  SkillsManagerParityAdapter,
  SkillsManagerSnapshot,
} from "@t3tools/client-runtime/state/skillsManager";
import { useGT } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { View, type TextInputInstance } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { SkillsActionButton, SkillsCapabilitySwitch } from "./SkillsControlPrimitives";
import { SkillsDeleteConfirmCard, SkillsFileEditor } from "./SkillsFileEditor";
import {
  runWithFinally,
  type SkillsDetailLeaveGuard,
  type SkillsDraftTargetChange,
  type SkillsLatchedLaunch,
} from "./skillsDetailTypes";
import {
  badgeLabel,
  copyIdentitySummary,
  deliveryChannelLabel,
  detailStatusBannerText,
  disabledReasonLabel,
  fileReadStatusLabel,
  observationResolutionLabel,
} from "./skillsLabels";
import { SkillsOperationOffers, usePlacementOperation } from "./SkillsOperationDetail";
import { formatSkillsError } from "./skillsReasonLabels";

interface FileEditState {
  readonly draft: string;
  readonly baseContent: string;
  readonly target: SkillsDraftTarget;
  readonly ackRevision: string | null;
  readonly ackContent: string | null;
}

export function SkillsInventoryDetail(props: {
  readonly adapter: SkillsManagerParityAdapter;
  readonly snapshot: SkillsManagerSnapshot;
  readonly detail: Extract<SkillsManagerSnapshot["detail"], { readonly kind: "inventory" }>;
  readonly activeLaunch?: SkillsLatchedLaunch | undefined;
  readonly onLeaveGuardChange: (guard: SkillsDetailLeaveGuard | null) => void;
  readonly onRequestCancelEdit: () => void;
  readonly onDraftTargetChange?: SkillsDraftTargetChange | undefined;
}) {
  const {
    adapter,
    snapshot,
    detail,
    activeLaunch,
    onLeaveGuardChange,
    onRequestCancelEdit,
    onDraftTargetChange,
  } = props;
  const gt = useGT();
  const { run } = usePlacementOperation();
  const navigation = useNavigation();
  const editorRef = useRef<TextInputInstance>(null);
  const [openedLaunch] = useState<SkillsLatchedLaunch | null>(() => activeLaunch ?? null);
  const [edit, setEdit] = useState<FileEditState | null>(null);
  const [submitting, setSubmitting] = useState<"save" | "delete" | "reread" | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isDirty = edit !== null && edit.draft !== edit.baseContent;

  const clearEdit = () => {
    setEdit(null);
    onDraftTargetChange?.("file", null);
    onLeaveGuardChange(null);
  };

  const syncDirty = (nextEdit: FileEditState | null) => {
    const dirty = nextEdit !== null && nextEdit.draft !== nextEdit.baseContent;
    onDraftTargetChange?.("file", dirty ? openedLaunch : null);
    onLeaveGuardChange(
      dirty
        ? {
            kind: "dirty",
            title: gt("Discard unsaved changes?"),
            message: gt("Your edits to this skill have not been saved."),
            onKeepEditing: () => editorRef.current?.focus(),
            onDiscardEdit: clearEdit,
            onDiscardAndClose: () => {
              clearEdit();
              adapter.closeDetail();
            },
          }
        : null,
    );
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases dirty latch and sheet leave guard when the detail unmounts
  useEffect(
    () => () => {
      onDraftTargetChange?.("file", null);
      onLeaveGuardChange(null);
    },
    [onDraftTargetChange, onLeaveGuardChange],
  );

  const currentRevision = detail.binding?.revision ?? null;
  const currentContent = detail.content;
  const isAcknowledged =
    edit !== null && edit.ackRevision === currentRevision && edit.ackContent === currentContent;
  const needsReloadReview =
    edit !== null &&
    !isAcknowledged &&
    detail.saveError !== "conflict" &&
    snapshot.detailStatus === undefined;
  const unreviewedReload = needsReloadReview && currentContent !== null ? currentContent : null;

  const saveCap = snapshot.controls.saveFile;
  const deleteCap = snapshot.controls.deleteFile;
  const rereadCap = detail.reread ?? snapshot.controls.rereadFile;
  const statusBanner = detailStatusBannerText(snapshot.detailStatus, detail.saveError, gt);
  const targetDrifted = edit !== null && edit.target.id !== snapshot.target.id;

  const runAction = (
    kind: "save" | "delete" | "reread",
    work: () => Promise<
      | { readonly ok: true }
      | { readonly ok: false; readonly error: Parameters<typeof formatSkillsError>[0] }
    >,
    onOk?: () => void,
    onDone?: () => void,
  ) => {
    setError(null);
    setSubmitting(kind);
    return runWithFinally(
      async () => {
        const res = await work();
        if (!res.ok) setError(formatSkillsError(res.error, gt));
        else onOk?.();
      },
      () => setError(formatSkillsError("operation-failed", gt)),
      () => {
        setSubmitting(null);
        onDone?.();
      },
    );
  };

  const updateEdit = (patch: Partial<FileEditState>) => {
    if (!edit) return;
    const next = { ...edit, ...patch };
    setEdit(next);
    syncDirty(next);
  };

  const handleCancelEdit = () => {
    if (!isDirty) return clearEdit();
    onRequestCancelEdit();
  };

  const openFile = detail.openFile;
  return (
    <View className="gap-3">
      <SkillsOperationOffers
        offers={detail.operations}
        onOpen={(id) => run(() => adapter.openOperation(id))}
      />
      {openFile ? (
        <SkillsActionButton
          capability={openFile.capability}
          label={gt("Open file")}
          onPress={() => {
            const result = adapter.openInventoryFile(openFile.id);
            if (!result.ok) {
              setError(formatSkillsError(result.error, gt));
              return;
            }
            const target = result.value;
            const params = { environmentId: target.environmentId, path: target.path.split("/") };
            adapter.closeDetail();
            if (target.kind === "thread")
              navigation.navigate("ThreadFile", { ...params, threadId: target.threadId });
            else navigation.navigate("NewTaskFile", { ...params, cwd: target.cwd });
          }}
        />
      ) : null}
      <View className="gap-1">
        <Text className="text-xs font-t3-medium text-foreground-muted">
          {copyIdentitySummary(detail.copyIdentity, gt)}
        </Text>
        {detail.displayPath ? (
          <Text selectable className="font-mono text-xs text-foreground-muted">
            {detail.displayPath}
          </Text>
        ) : null}
      </View>
      <View className="flex-row flex-wrap gap-1.5">
        {detail.row.badges.map((badge) => (
          <View key={badge} className="rounded-full bg-secondary px-2.5 py-0.5">
            <Text className="text-xs text-secondary-foreground">{badgeLabel(badge, gt)}</Text>
          </View>
        ))}
      </View>
      {statusBanner ? (
        <View className="gap-2 rounded-xl border border-border bg-card p-3">
          <Text accessibilityRole="alert" className="text-xs text-warning-foreground">
            {statusBanner}
          </Text>
          <SkillsActionButton
            hideWhenNotApplicable
            capability={rereadCap}
            label={submitting === "reread" ? gt("Reloading…") : gt("Reload copy")}
            onPress={() => void runAction("reread", () => adapter.rereadFile())}
          />
        </View>
      ) : null}
      {targetDrifted ? (
        <Text accessibilityRole="alert" className="text-xs text-warning-foreground">
          {gt("Active target moved from {origin}. Saving keeps your draft bound to it.", {
            origin: edit.target.environmentLabel,
          })}
        </Text>
      ) : null}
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
      {submitting !== null ? (
        <View className="flex-row items-center gap-2 rounded-xl border border-border bg-card px-3 py-2">
          <AppActivityIndicator />
          <Text accessibilityLiveRegion="polite" className="text-xs text-foreground-muted">
            {submitting === "save"
              ? gt("Saving skill file…")
              : submitting === "delete"
                ? gt("Deleting skill file…")
                : gt("Reloading skill file…")}
          </Text>
        </View>
      ) : null}
      {error ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {error}
        </Text>
      ) : null}
      {snapshot.filePins.length > 0 ? (
        <View className="gap-1 rounded-xl border border-border bg-card px-3 py-2">
          {snapshot.filePins.map((pin) => (
            <SkillsCapabilitySwitch
              key={pin.key}
              capability={pin.toggle}
              label={gt("Pin {key}", { key: pin.key })}
              value={pin.pinned}
              onValueChange={() => void adapter.togglePin(detail.row.ref, pin.key)}
            />
          ))}
        </View>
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
                {obs.instanceId} ({obs.driver}) · {obs.nativeName} ·{" "}
                {observationResolutionLabel(obs.resolution, gt)}
              </Text>
              <Text className="text-xs text-foreground-muted">
                {badgeLabel(obs.provenance, gt)}
                {obs.pinKey ? ` · ${gt("Pin key: {key}", { key: obs.pinKey })}` : ""}
                {obs.deliveryChannels.length > 0
                  ? ` · ${obs.deliveryChannels.map((ch) => deliveryChannelLabel(ch, gt)).join(", ")}`
                  : ""}
                {obs.disabledReason ? ` · ${disabledReasonLabel(obs.disabledReason, gt)}` : ""}
              </Text>
            </View>
          ))}
        </View>
      ) : null}
      {edit ? (
        <SkillsFileEditor
          ref={editorRef}
          draft={edit.draft}
          onChangeDraft={(draft) => updateEdit({ draft })}
          unreviewedReload={unreviewedReload}
          needsReloadReview={needsReloadReview}
          onUseReloaded={(content) =>
            updateEdit({
              baseContent: content,
              draft: content,
              ackRevision: currentRevision,
              ackContent: content,
            })
          }
          onKeepDraft={() =>
            updateEdit({ ackRevision: currentRevision, ackContent: currentContent })
          }
          saveCapability={saveCap}
          saving={submitting === "save"}
          editable={submitting === null}
          onSave={() =>
            void runAction("save", () => adapter.saveFile(edit.draft, edit.target.id), clearEdit)
          }
          onCancel={handleCancelEdit}
        />
      ) : detail.content !== null ? (
        <View className="rounded-xl border border-border bg-card p-3">
          <Text selectable className="font-mono text-xs text-foreground">
            {detail.content}
          </Text>
        </View>
      ) : (
        <Text className="text-sm text-foreground-muted">
          {fileReadStatusLabel(detail.status, gt)}
        </Text>
      )}
      {!edit ? (
        <View className="gap-2">
          {confirmDelete ? (
            <SkillsDeleteConfirmCard
              name={detail.copyIdentity.name}
              displayPath={detail.displayPath}
              cleanupTarget={detail.cleanupTarget}
              deleteCapability={deleteCap}
              onConfirm={() =>
                void runAction(
                  "delete",
                  () => adapter.deleteFile(),
                  undefined,
                  () => setConfirmDelete(false),
                )
              }
              onCancel={() => setConfirmDelete(false)}
            />
          ) : (
            <View className="flex-row flex-wrap gap-2">
              <SkillsActionButton
                capability={saveCap}
                label={gt("Edit")}
                onPress={() => {
                  const content = detail.content ?? "";
                  setEdit({
                    draft: content,
                    baseContent: content,
                    target: snapshot.target,
                    ackRevision: currentRevision,
                    ackContent: currentContent,
                  });
                }}
              />
              <SkillsActionButton
                capability={deleteCap}
                tone="danger"
                label={gt("Delete")}
                onPress={() => setConfirmDelete(true)}
              />
            </View>
          )}
        </View>
      ) : null}
    </View>
  );
}
