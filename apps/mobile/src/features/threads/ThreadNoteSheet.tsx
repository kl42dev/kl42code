import {
  THREAD_NOTE_MAX_LENGTH,
  type OrchestrationV2ThreadNote,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react-native";
import { useState } from "react";
import { ScrollView, View } from "react-native";
import { useKeyboardState } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Sheet } from "../../components/ui/Sheet";
import { useEditThreadRoster } from "../../state/threadRoster";
import { SkillsDiscardConfirmBanner } from "../skills/SkillsBanners";

/** Mount it to open it: the draft starts from the note as it is then. */
export function ThreadNoteSheet(props: {
  readonly threadRef: ScopedThreadRef;
  readonly note: OrchestrationV2ThreadNote | null;
  readonly editable: boolean;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const keyboardHeight = useKeyboardState((keyboard) => keyboard.height);
  const { edit, pending } = useEditThreadRoster(props.threadRef);
  const current = props.note?.text ?? "";
  const [base, setBase] = useState(current);
  const [draft, setDraft] = useState(current);
  const [confirmingLeave, setConfirmingLeave] = useState(false);
  const dirty = props.editable && draft !== base && draft !== current;
  // An agent or another client can write the note while this one is being edited.
  const changedElsewhere = current !== base && current !== draft;
  const save = async (text: string) => {
    const saved = await edit(
      { type: "thread.note.set", text: text.trim() === "" ? null : text },
      gt("Could not save the note"),
    );
    if (saved) props.onClose();
  };
  return (
    <Sheet
      title={gt("Thread note")}
      dismissDisabled={pending}
      onRequestClose={dirty ? () => setConfirmingLeave(true) : undefined}
      onClose={props.onClose}
    >
      {confirmingLeave && dirty ? (
        <SkillsDiscardConfirmBanner
          title={gt("Discard changes to the note?")}
          message={gt("Your unsaved text will be lost.")}
          onKeepEditing={() => setConfirmingLeave(false)}
          onDiscard={props.onClose}
        />
      ) : null}
      <ScrollView
        contentInset={{ bottom: keyboardHeight }}
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        className="flex-1"
        contentContainerClassName="gap-3 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 20) + 20 }}
      >
        <Text className="text-xs text-foreground-muted">
          <T>Agents working in this thread can read and change this note too.</T>
        </Text>
        {props.editable ? (
          <>
            <AppTextInput
              accessibilityLabel={gt("Thread note")}
              placeholder={gt("Goals, decisions, or what to do next")}
              multiline
              textAlignVertical="top"
              maxLength={THREAD_NOTE_MAX_LENGTH}
              editable={!pending}
              value={draft}
              onChangeText={setDraft}
              className="min-h-32 ios:max-h-36"
            />
            {changedElsewhere ? (
              <View className="gap-2" accessibilityLiveRegion="polite">
                <Text className="text-xs text-warning-foreground">
                  <T>The note changed while you were editing. Saving replaces it.</T>
                </Text>
                <Button
                  size="compact"
                  label={gt("Load latest")}
                  onPress={() => {
                    setBase(current);
                    setDraft(current);
                  }}
                />
              </View>
            ) : null}
            <Button
              tone="primary"
              fullWidth
              label={gt("Save")}
              loading={pending}
              disabled={draft === current}
              onPress={() => void save(draft)}
            />
            {current === "" ? null : (
              <Button
                tone="danger"
                fullWidth
                label={gt("Clear note")}
                disabled={pending}
                onPress={() => void save("")}
              />
            )}
          </>
        ) : (
          <Text selectable className="text-sm text-foreground">
            {current}
          </Text>
        )}
      </ScrollView>
    </Sheet>
  );
}
