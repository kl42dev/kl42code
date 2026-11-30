import type {
  SkillsDetail,
  SkillsManagerAdapter,
  SkillsManagerSnapshot,
} from "@t3tools/client-runtime/state/skillsManager";
import type { ProviderDriverKind } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Alert, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import type { SkillsDetailLeaveGuard, SkillsMutationReceipt } from "./skillsDetailTypes";
import {
  badgeLabel,
  deliveryChannelLabel,
  disabledReasonLabel,
  fileReadStatusLabel,
  formatSkillsError,
  observationResolutionLabel,
} from "./skillsLabels";

export function SkillsInventoryDetail(props: {
  readonly adapter: SkillsManagerAdapter;
  readonly snapshot: SkillsManagerSnapshot;
  readonly detail: Extract<SkillsDetail, { readonly kind: "inventory" }>;
  readonly identity: string;
  readonly onLeaveGuardChange: (guard: SkillsDetailLeaveGuard | null) => void;
  readonly onReceipt: (receipt: SkillsMutationReceipt) => void;
  readonly onCloseAfterDiscard: () => void;
}) {
  const {
    adapter,
    snapshot,
    detail,
    identity,
    onLeaveGuardChange,
    onReceipt,
    onCloseAfterDiscard,
  } = props;
  const gt = useGT();
  const originalContent = detail.content ?? "";
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(originalContent);
  const [submitting, setSubmitting] = useState<"save" | "delete" | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const busy = snapshot.busy || submitting !== null;
  const canSave = snapshot.permissions.saveFile && !busy;
  const canDelete = snapshot.permissions.deleteFile && !busy;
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

  const updateEditGuard = (nextEditing: boolean, nextDraft: string) => {
    if (!nextEditing || nextDraft === originalContent) {
      onLeaveGuardChange(null);
      return;
    }
    onLeaveGuardChange({
      kind: "dirty",
      identity,
      title: gt("Discard unsaved changes?"),
      message: gt("Your edits to this skill have not been saved."),
      onDiscard: () => {
        setEditing(false);
        setDraft(originalContent);
        onLeaveGuardChange(null);
        onCloseAfterDiscard();
      },
    });
  };

  const handleSave = async () => {
    setError(null);
    setSubmitting("save");
    onLeaveGuardChange({ kind: "in-flight" });
    const res = await adapter.saveFile(draft);
    setSubmitting(null);
    if (res.ok) {
      setEditing(false);
      onLeaveGuardChange(null);
      onReceipt({
        tone: "info",
        message: gt("Saved {name}.", { name: detail.row.name }),
      });
    } else {
      updateEditGuard(true, draft);
      setError(formatSkillsError(res.error, gt));
    }
  };

  const handleCancelEdit = () => {
    if (submitting !== null) return;
    if (draft === originalContent) {
      setEditing(false);
      onLeaveGuardChange(null);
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
            onLeaveGuardChange(null);
          },
        },
      ],
    );
  };

  const handleDelete = async (driver?: ProviderDriverKind) => {
    setError(null);
    setSubmitting("delete");
    onLeaveGuardChange({ kind: "in-flight" });
    const res = await adapter.deleteFile(driver);
    setSubmitting(null);
    setConfirmDelete(false);
    onLeaveGuardChange(null);
    if (!res.ok) {
      setError(formatSkillsError(res.error, gt));
      return;
    }
    const { deleted, remaining, pinError } = res.value;
    if (!deleted) {
      onReceipt({
        tone: "warning",
        message: gt("{name} was not deleted.", { name: detail.row.name }),
      });
      return;
    }
    if (pinError) {
      onReceipt({
        tone: "warning",
        message: gt("Deleted file on disk, but pins were not updated ({reason}).", {
          reason: formatSkillsError(pinError, gt),
        }),
      });
      return;
    }
    if (remaining === "some") {
      onReceipt({
        tone: "info",
        message: gt("Deleted {name}. Pin kept because another copy remains.", {
          name: detail.row.name,
        }),
      });
      return;
    }
    if (remaining === "unknown") {
      onReceipt({
        tone: "warning",
        message: gt("Deleted {name}. Pin kept because remaining copies could not be confirmed.", {
          name: detail.row.name,
        }),
      });
      return;
    }
    onReceipt({
      tone: "info",
      message: gt("Deleted {name}.", { name: detail.row.name }),
    });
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
      {submitting !== null ? (
        <View className="flex-row items-center gap-2 rounded-xl border border-border bg-card px-3 py-2">
          <AppActivityIndicator />
          <Text accessibilityLiveRegion="polite" className="text-xs text-foreground-muted">
            {submitting === "save" ? gt("Saving skill file…") : gt("Deleting skill file…")}
          </Text>
        </View>
      ) : null}
      {error ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {error}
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
          <AppTextInput
            accessibilityLabel={gt("Skill file content")}
            multiline
            editable={submitting === null}
            value={draft}
            onChangeText={(next) => {
              setDraft(next);
              updateEditGuard(true, next);
            }}
            autoCapitalize="none"
            autoCorrect={false}
            className="min-h-40 font-mono text-xs"
          />
          <View className="flex-row flex-wrap gap-2">
            <Button
              size="compact"
              tone="primary"
              disabled={!canSave}
              accessibilityHint={saveHint}
              label={submitting === "save" ? gt("Saving…") : gt("Save")}
              onPress={() => void handleSave()}
            />
            <Button
              size="compact"
              tone="text"
              disabled={busy}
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
        <View className="flex-row flex-wrap gap-2">
          <Button
            size="compact"
            tone="secondary"
            disabled={!canSave}
            accessibilityHint={saveHint}
            label={gt("Edit")}
            onPress={() => {
              setDraft(originalContent);
              setEditing(true);
              onLeaveGuardChange(null);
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
                disabled={busy}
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
