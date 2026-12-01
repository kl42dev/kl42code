import type {
  SkillsDetail,
  SkillsDraftTarget,
  SkillsManagerAdapter,
  SkillsManagerSnapshot,
} from "@t3tools/client-runtime/state/skillsManager";
import { useGT } from "gt-react-native";
import { useCallback, useEffect, useState } from "react";
import { Alert, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { SkillsActionButton, SkillsCapabilitySwitch } from "./SkillsControlPrimitives";
import { SkillsFileEditor } from "./SkillsFileEditor";
import { runWithFinally, type SkillsDetailLeaveGuard } from "./skillsDetailTypes";
import {
  badgeLabel,
  copyIdentitySummary,
  deliveryChannelLabel,
  detailStatusBannerText,
  disabledReasonLabel,
  fileReadStatusLabel,
  observationResolutionLabel,
  pinTargetLabel,
} from "./skillsLabels";
import { formatSkillsError } from "./skillsReasonLabels";

interface FileEditState {
  readonly draft: string;
  readonly baseContent: string;
  readonly target: SkillsDraftTarget;
  readonly rereadSeq: number;
  readonly ackRevision: string | null;
  readonly ackContent: string | null;
  readonly ackRereadSeq: number;
}

export function SkillsInventoryDetail(props: {
  readonly adapter: SkillsManagerAdapter;
  readonly snapshot: SkillsManagerSnapshot;
  readonly detail: Extract<SkillsDetail, { readonly kind: "inventory" }>;
  readonly identity: string;
  readonly onLeaveGuardChange: (guard: SkillsDetailLeaveGuard | null) => void;
  readonly onCloseAfterDiscard: () => void;
}) {
  const { adapter, snapshot, detail, identity, onLeaveGuardChange, onCloseAfterDiscard } = props;
  const gt = useGT();
  const [edit, setEdit] = useState<FileEditState | null>(null);
  const [submitting, setSubmitting] = useState<"save" | "delete" | "reread" | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isDirty = edit !== null && edit.draft !== edit.baseContent;
  const clearEdit = useCallback(() => setEdit(null), []);
  const discardTitle = gt("Discard unsaved changes?");
  const discardMessage = gt("Your edits to this skill have not been saved.");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers sheet leave guard when the file draft is dirty
  useEffect(() => {
    onLeaveGuardChange(
      isDirty
        ? {
            kind: "dirty",
            identity,
            title: discardTitle,
            message: discardMessage,
            onDiscard: () => {
              clearEdit();
              onCloseAfterDiscard();
            },
          }
        : null,
    );
  }, [
    clearEdit,
    discardMessage,
    discardTitle,
    identity,
    isDirty,
    onCloseAfterDiscard,
    onLeaveGuardChange,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases sheet leave guard when the detail unmounts
  useEffect(() => () => onLeaveGuardChange(null), [onLeaveGuardChange]);

  const currentRevision = detail.binding?.revision ?? null;
  const currentContent = detail.content;
  const isAcknowledged =
    edit !== null &&
    edit.ackRereadSeq === edit.rereadSeq &&
    edit.ackRevision === currentRevision &&
    edit.ackContent === currentContent;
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

  const handleSave = () => {
    if (!edit) return;
    setError(null);
    setSubmitting("save");
    return runWithFinally(
      async () => {
        const res = await adapter.saveFile(edit.draft, edit.target.id);
        if (!res.ok) {
          setError(formatSkillsError(res.error, gt));
          return;
        }
        clearEdit();
      },
      () => setError(formatSkillsError("operation-failed", gt)),
      () => setSubmitting(null),
    );
  };

  const handleReread = () => {
    setError(null);
    setSubmitting("reread");
    return runWithFinally(
      async () => {
        const res = await adapter.rereadFile();
        if (!res.ok) {
          setError(formatSkillsError(res.error, gt));
          return;
        }
        setEdit((prev) => (prev ? { ...prev, rereadSeq: prev.rereadSeq + 1 } : null));
      },
      () => setError(formatSkillsError("operation-failed", gt)),
      () => setSubmitting(null),
    );
  };

  const handleCancelEdit = () => {
    if (!isDirty) return clearEdit();
    Alert.alert(discardTitle, discardMessage, [
      { text: gt("Keep editing"), style: "cancel" },
      { text: gt("Discard"), style: "destructive", onPress: clearEdit },
    ]);
  };

  const handleDelete = () => {
    setError(null);
    setSubmitting("delete");
    return runWithFinally(
      async () => {
        const res = await adapter.deleteFile();
        if (!res.ok) setError(formatSkillsError(res.error, gt));
      },
      () => setError(formatSkillsError("operation-failed", gt)),
      () => {
        setSubmitting(null);
        setConfirmDelete(false);
      },
    );
  };

  return (
    <View className="gap-3">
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
            onPress={() => void handleReread()}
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
          draft={edit.draft}
          onChangeDraft={(draft) => setEdit((prev) => (prev ? { ...prev, draft } : null))}
          unreviewedReload={unreviewedReload}
          needsReloadReview={needsReloadReview}
          onUseReloaded={(content) =>
            setEdit((prev) =>
              prev
                ? {
                    ...prev,
                    baseContent: content,
                    draft: content,
                    ackRevision: currentRevision,
                    ackContent: content,
                    ackRereadSeq: prev.rereadSeq,
                  }
                : null,
            )
          }
          onKeepDraft={() =>
            setEdit((prev) =>
              prev
                ? {
                    ...prev,
                    ackRevision: currentRevision,
                    ackContent: currentContent,
                    ackRereadSeq: prev.rereadSeq,
                  }
                : null,
            )
          }
          saveCapability={saveCap}
          saving={submitting === "save"}
          editable={submitting === null}
          onSave={() => void handleSave()}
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
            <View className="gap-2 rounded-xl border border-border bg-card p-3">
              <Text className="text-xs font-t3-medium text-foreground">
                {gt("Delete {name}?", { name: detail.copyIdentity.name })}
              </Text>
              {detail.displayPath ? (
                <Text selectable className="font-mono text-xs text-foreground-muted">
                  {detail.displayPath}
                </Text>
              ) : null}
              <Text className="text-xs text-foreground-muted">
                {detail.cleanupTarget
                  ? gt("If no other copy remains, also unpins from {scope}.", {
                      scope: pinTargetLabel(detail.cleanupTarget, gt),
                    })
                  : gt("Removes the file on disk without changing pins.")}
              </Text>
              <View className="flex-row flex-wrap gap-2">
                <SkillsActionButton
                  capability={deleteCap}
                  tone="danger"
                  label={gt("Confirm delete")}
                  onPress={() => void handleDelete()}
                />
                <Button
                  size="compact"
                  tone="text"
                  label={gt("Cancel")}
                  onPress={() => setConfirmDelete(false)}
                />
              </View>
            </View>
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
                    rereadSeq: 0,
                    ackRevision: currentRevision,
                    ackContent: currentContent,
                    ackRereadSeq: 0,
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
