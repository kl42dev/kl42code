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
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { SkillsActionButton, SkillsCapabilitySwitch } from "./SkillsControlPrimitives";
import type { SkillsDetailLeaveGuard } from "./skillsDetailTypes";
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
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(detail.content ?? "");
  const [baseContent, setBaseContent] = useState(detail.content ?? "");
  const [draftTarget, setDraftTarget] = useState<SkillsDraftTarget | null>(null);
  const [hadConflict, setHadConflict] = useState(false);
  const [conflictReread, setConflictReread] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState<"save" | "delete" | "reread" | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isConflictState = detail.saveError === "conflict";
  if (editing && isConflictState && !hadConflict) setHadConflict(true);
  const isDirty = editing && draft !== baseContent;

  const clearEdit = useCallback(() => {
    setEditing(false);
    setDraftTarget(null);
    setHadConflict(false);
    setConflictReread(null);
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers sheet leave guard only when primitive dirty or submitting state changes
  useEffect(() => {
    if (submitting === "save" || submitting === "delete") {
      onLeaveGuardChange({ kind: "in-flight" });
      return;
    }
    if (isDirty) {
      onLeaveGuardChange({
        kind: "dirty",
        identity,
        title: gt("Discard unsaved changes?"),
        message: gt("Your edits to this skill have not been saved."),
        onDiscard: () => {
          clearEdit();
          onCloseAfterDiscard();
        },
      });
      return;
    }
    onLeaveGuardChange(null);
  }, [clearEdit, gt, identity, isDirty, onCloseAfterDiscard, onLeaveGuardChange, submitting]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases sheet leave guard when the detail unmounts
  useEffect(() => () => onLeaveGuardChange(null), [onLeaveGuardChange]);

  const unreviewedReload =
    editing && !isConflictState && snapshot.detailStatus !== "stale"
      ? (conflictReread ??
        (hadConflict && detail.content !== null && detail.content !== baseContent
          ? detail.content
          : null))
      : null;

  const diskDiffersFromBase =
    editing &&
    unreviewedReload === null &&
    detail.content !== null &&
    detail.content !== baseContent &&
    detail.content !== draft;

  const saveCap = snapshot.controls.saveFile;
  const deleteCap = snapshot.controls.deleteFile;
  const rereadCap = detail.reread ?? snapshot.controls.rereadFile;
  const statusBanner = detailStatusBannerText(snapshot.detailStatus, detail.saveError, gt);
  const targetDrifted = editing && draftTarget !== null && draftTarget.id !== snapshot.target.id;

  const handleSave = async () => {
    setError(null);
    setSubmitting("save");
    const res = await adapter.saveFile(draft, draftTarget?.id ?? snapshot.target.id);
    setSubmitting(null);
    if (!res.ok) {
      if (res.error === "conflict") setHadConflict(true);
      setError(formatSkillsError(res.error, gt));
      return;
    }
    clearEdit();
  };

  const handleReread = async () => {
    setError(null);
    setSubmitting("reread");
    const wasConflict = isConflictState || hadConflict;
    const res = await adapter.rereadFile();
    setSubmitting(null);
    if (!res.ok) {
      setError(formatSkillsError(res.error, gt));
      return;
    }
    const latest = adapter.getSnapshot().detail;
    if (wasConflict && latest?.kind === "inventory" && latest.content !== null) {
      setHadConflict(true);
      setConflictReread(latest.content);
    }
  };

  const handleCancelEdit = () => {
    if (submitting !== null) return;
    if (!isDirty) return clearEdit();
    Alert.alert(
      gt("Discard unsaved changes?"),
      gt("Your edits to this skill have not been saved."),
      [
        { text: gt("Keep editing"), style: "cancel" },
        { text: gt("Discard"), style: "destructive", onPress: clearEdit },
      ],
    );
  };

  const handleDelete = async () => {
    setError(null);
    setSubmitting("delete");
    const res = await adapter.deleteFile();
    setSubmitting(null);
    setConfirmDelete(false);
    if (!res.ok) setError(formatSkillsError(res.error, gt));
  };

  const adoptReloaded = (content: string) => {
    setBaseContent(content);
    setDraft(content);
    setHadConflict(false);
    setConflictReread(null);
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
            origin: draftTarget.environmentLabel,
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
      {editing ? (
        <View className="gap-3">
          {unreviewedReload !== null ? (
            <View className="gap-2 rounded-xl border border-border bg-card p-3">
              <Text
                accessibilityRole="alert"
                className="text-xs font-t3-semibold text-warning-foreground"
              >
                {gt("Reloaded file from disk")}
              </Text>
              <Text selectable className="font-mono text-xs text-foreground">
                {unreviewedReload}
              </Text>
              <View className="flex-row flex-wrap gap-2">
                <Button
                  size="compact"
                  tone="secondary"
                  label={gt("Use reloaded copy")}
                  onPress={() => adoptReloaded(unreviewedReload)}
                />
                <Button
                  size="compact"
                  tone="secondary"
                  label={gt("Keep my draft")}
                  onPress={() => {
                    setHadConflict(false);
                    setConflictReread(null);
                  }}
                />
              </View>
            </View>
          ) : null}
          <AppTextInput
            accessibilityLabel={gt("Skill file content")}
            multiline
            editable={submitting === null}
            value={draft}
            onChangeText={setDraft}
            autoCapitalize="none"
            autoCorrect={false}
            className="min-h-40 font-mono text-xs"
          />
          {diskDiffersFromBase ? (
            <Button
              size="compact"
              tone="secondary"
              label={gt("Use reloaded copy")}
              onPress={() => adoptReloaded(detail.content ?? "")}
            />
          ) : null}
          <View className="flex-row flex-wrap gap-2">
            <SkillsActionButton
              capability={saveCap}
              overrideDisabledReason={
                unreviewedReload !== null
                  ? gt(
                      "Review the reloaded file and choose Keep my draft or Use reloaded copy before saving.",
                    )
                  : undefined
              }
              tone="primary"
              label={submitting === "save" ? gt("Saving…") : gt("Save")}
              onPress={() => void handleSave()}
            />
            <Button
              size="compact"
              tone="text"
              disabled={submitting !== null}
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
          {fileReadStatusLabel(detail.status, gt)}
        </Text>
      )}
      {!editing ? (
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
                  disabled={submitting !== null}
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
                  setBaseContent(content);
                  setDraft(content);
                  setDraftTarget(snapshot.target);
                  setHadConflict(false);
                  setConflictReread(null);
                  setEditing(true);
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
