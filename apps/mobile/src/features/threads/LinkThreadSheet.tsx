import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  selectThreadLinkCandidates,
  type ThreadRoster,
} from "@t3tools/client-runtime/state/thread-roster";
import { THREAD_LINK_NOTE_MAX_LENGTH, type ScopedThreadRef } from "@t3tools/contracts";
import { foldSearchQuery } from "@t3tools/shared/paletteSearch";
import { T, useGT } from "gt-react-native";
import { useState } from "react";
import { ScrollView } from "react-native";
import { useKeyboardState } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListSection } from "../../components/ui/ListSection";
import { Sheet } from "../../components/ui/Sheet";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { useProjects, useVisibleThreadShells } from "../../state/entities";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { useThreadSearch } from "../../state/queries";
import { useEditThreadRoster } from "../../state/threadRoster";

/** Mount it to open it. Picks a thread here or in a linked environment, with an optional note. */
export function LinkThreadSheet(props: {
  readonly threadRef: ScopedThreadRef;
  readonly roster: ThreadRoster | null;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const keyboardHeight = useKeyboardState((keyboard) => keyboard.height);
  const { edit, pending } = useEditThreadRoster(props.threadRef);
  const environmentNames = useLinkedEnvironments(props.threadRef.environmentId);
  const shells = useVisibleThreadShells();
  const projects = useProjects();
  const [query, setQuery] = useState("");
  const [note, setNote] = useState("");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  // Mounts older settled threads matching the query, which shells may leave out.
  useThreadSearch([props.threadRef.environmentId, ...environmentNames.keys()], query, {
    titlesOnly: true,
  });
  const projectNames = new Map(
    projects.map((project) => [`${project.environmentId}:${project.id}`, project.title]),
  );
  const placeOf = (thread: EnvironmentThreadShell) =>
    [
      projectNames.get(`${thread.environmentId}:${thread.projectId}`),
      thread.environmentId === props.threadRef.environmentId
        ? undefined
        : environmentNames.get(thread.environmentId),
    ]
      .filter((part) => part !== undefined)
      .join(" · ");
  const foldedQuery = foldSearchQuery(query);
  const candidates = selectThreadLinkCandidates({
    ref: props.threadRef,
    roster: props.roster,
    shells,
    linkedEnvironmentIds: environmentNames,
    matches: (thread) =>
      foldSearchQuery(`${thread.title} ${placeOf(thread)}`).includes(foldedQuery),
  });
  // A picked thread can stop being offered: linked elsewhere, archived, or filtered out.
  const selected =
    candidates.find((thread) => scopedThreadKey(thread.environmentId, thread.id) === selectedKey) ??
    null;
  const submit = async () => {
    if (selected === null) return;
    const linked = await edit(
      {
        type: "thread.link.record",
        kind: "coordinated",
        targetThreadId: selected.id,
        ...(selected.title.trim() === "" ? {} : { targetTitle: selected.title }),
        ...(selected.environmentId === props.threadRef.environmentId
          ? {}
          : { targetEnvironmentId: selected.environmentId }),
        ...(note.trim() === "" ? {} : { note: note.trim() }),
      },
      gt("Could not link the thread"),
    );
    if (linked) props.onClose();
  };
  return (
    <Sheet
      title={gt("Link thread")}
      detents={[0.9]}
      dismissDisabled={pending}
      onClose={props.onClose}
    >
      <ScrollView
        contentInset={{ bottom: keyboardHeight }}
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        className="flex-1"
        contentContainerClassName="gap-3 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 20) + 20 }}
      >
        <Text className="text-xs text-foreground-muted">
          <T>List another thread with this one, so you and its agent can follow it from here.</T>
        </Text>
        <AppTextInput
          accessibilityLabel={gt("Search threads or projects")}
          placeholder={gt("Search threads or projects")}
          autoCapitalize="none"
          autoCorrect={false}
          editable={!pending}
          value={query}
          onChangeText={setQuery}
        />
        <AppTextInput
          accessibilityLabel={gt("Note (optional)")}
          placeholder={gt("Note (optional)")}
          maxLength={THREAD_LINK_NOTE_MAX_LENGTH}
          editable={!pending}
          value={note}
          onChangeText={setNote}
        />
        <Button
          tone="primary"
          fullWidth
          icon="link"
          label={
            selected === null
              ? gt("Choose a thread")
              : gt("Link {title}", { title: selected.title || gt("Untitled thread") })
          }
          loading={pending}
          disabled={selected === null}
          onPress={() => void submit()}
        />
        {props.roster === null ? null : candidates.length === 0 ? (
          <Text className="py-6 text-center text-sm text-foreground-muted">
            <T>No active threads found.</T>
          </Text>
        ) : (
          <ListSection>
            {candidates.map((thread, index) => {
              const key = scopedThreadKey(thread.environmentId, thread.id);
              return (
                <ListChoiceRow
                  key={key}
                  label={thread.title || gt("Untitled thread")}
                  description={placeOf(thread)}
                  selected={key === selectedKey}
                  separated={index > 0}
                  disabled={pending}
                  onPress={() => setSelectedKey(key)}
                />
              );
            })}
          </ListSection>
        )}
      </ScrollView>
    </Sheet>
  );
}
