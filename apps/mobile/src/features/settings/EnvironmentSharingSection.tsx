import { RegistryContext, useAtomSubscribe, useAtomValue } from "@effect/atom-react";
import { formatWsConnectAccountLabel } from "@t3tools/client-runtime/relay";
import {
  canFinishStopping,
  shareLineText,
  sharingBlockerText,
  sharingFailureText,
  sharingMembersErrorText,
  sharingMembersNote,
  sharingNotice,
  stopSharingText,
  type EnvironmentShare,
  type EnvironmentSharing,
  type SharingFailure,
} from "@t3tools/client-runtime/relay/team-host-sharing";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import type { Atom } from "effect/reactivity";
import { useContext, useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { teamHostSharing } from "../../connection/personalHosts";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import {
  WsConnectActions,
  WsConnectField,
  WsConnectSheet,
} from "./components/WsConnectSettingsParts";

/** The teams an environment is shared with, for its owner. */
export function EnvironmentSharingSection({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const sharing = useAtomValue(teamHostSharing.environment(environmentId));
  const [opened, setOpened] = useState<{ readonly share: EnvironmentShare | null } | null>(null);
  const [stopping, setStopping] = useState(false);
  const [failed, setFailed] = useState<{
    readonly share: EnvironmentShare;
    readonly failure: SharingFailure;
  } | null>(null);
  useAtomSubscribe(teamHostSharing.signedInAtom, () => setFailed(null));
  if (sharing === null) return null;
  const { label, shares, status } = sharing;

  async function stop(share: EnvironmentShare) {
    setStopping(true);
    const failure = await teamHostSharing.stop(registry, share);
    setFailed(failure && { share, failure });
    setStopping(false);
  }

  const confirmStop = (share: EnvironmentShare) =>
    Dialog.confirm({
      title: gt("Stop sharing {label}?", { label }),
      message: stopSharingText(share, sharing, m),
      confirmText: gt("Stop sharing"),
      destructive: true,
      onConfirm: () => void stop(share),
    });

  return (
    <SettingsSection
      title={gt("Share with a team")}
      footer={
        status === "check-failed"
          ? (sharingBlockerText(sharing, null, m) ?? undefined)
          : gt(
              "The members you choose can work on this environment. They all see the same threads.",
            )
      }
    >
      {shares.map((share) => (
        <View key={share.teamId} className="gap-2 px-4 py-3">
          <Text className="text-sm text-foreground">{shareLineText(share, m)}</Text>
          <WsConnectActions>
            {share.state === "elsewhere" ? null : (
              <Button
                size="compact"
                label={
                  share.state === "active"
                    ? gt("Members")
                    : share.state === "paused"
                      ? gt("Confirm…")
                      : gt("Share again")
                }
                disabled={stopping || status !== "ready"}
                onPress={() => setOpened({ share })}
              />
            )}
            <Button
              size="compact"
              tone="danger"
              label={gt("Stop sharing")}
              disabled={stopping}
              onPress={() => confirmStop(share)}
            />
          </WsConnectActions>
        </View>
      ))}
      {failed ? (
        <>
          <Text accessibilityRole="alert" className="px-4 pb-3 text-sm text-danger-foreground">
            {sharingFailureText(failed.failure, m)}
          </Text>
          {canFinishStopping(failed.failure) ? (
            <ListActionRow
              label={gt("Try again")}
              loading={stopping}
              onPress={() => void stop(failed.share)}
            />
          ) : null}
        </>
      ) : null}
      {status === "check-failed" ? (
        <ListActionRow
          label={gt("Check again")}
          onPress={() => void teamHostSharing.refresh(registry, environmentId)}
        />
      ) : (
        <ListActionRow
          label={shares.length > 0 ? gt("Share with another team") : gt("Share")}
          disabled={stopping}
          onPress={() => setOpened({ share: null })}
        />
      )}
      {opened ? (
        <ShareEnvironmentSheet
          environmentId={environmentId}
          share={opened.share}
          onClose={() => setOpened(null)}
        />
      ) : null}
    </SettingsSection>
  );
}

/** What the owner still has to do about teams that lost access, on the environment's own row. */
export function InactiveShares({ sharing }: { readonly sharing: EnvironmentSharing }) {
  const gt = useGT();
  const m = useMessages();
  const [opened, setOpened] = useState<EnvironmentShare | null>(null);
  const waiting =
    sharing.status === "ready"
      ? sharing.shares.filter(({ state }) => state === "paused" || state === "ended")
      : [];
  return (
    <>
      {waiting.map((share) => (
        <Pressable
          key={share.teamId}
          accessibilityRole="button"
          className="min-h-11 flex-row items-center gap-3 border-t border-border-subtle px-4 py-2 active:opacity-70"
          onPress={() => setOpened(share)}
        >
          <Text className="min-w-0 flex-1 text-xs text-warning-foreground">
            {shareLineText(share, m)}
          </Text>
          <Text className="text-xs font-t3-bold text-foreground">
            {share.state === "paused" ? gt("Confirm…") : gt("Share again")}
          </Text>
        </Pressable>
      ))}
      {opened ? (
        <ShareEnvironmentSheet
          environmentId={sharing.environmentId}
          share={opened}
          onClose={() => setOpened(null)}
        />
      ) : null}
    </>
  );
}

/** Shares with a team, confirms a paused share, or changes who has access through one. */
function ShareEnvironmentSheet({
  environmentId,
  share,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly share: EnvironmentShare | null;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const sharing = useAtomValue(teamHostSharing.environment(environmentId));
  const [picked, setPicked] = useState<string | null>(null);
  const [chosen, setChosen] = useState<ReadonlySet<string> | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const [addressesOpen, setAddressesOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  // Once started, a share is in the environment's state, so the sheet keeps what it began with.
  const [started, setStarted] = useState<EnvironmentSharing | null>(null);
  const [failure, setFailure] = useState<SharingFailure | null>(null);
  const view = started ?? sharing;
  const teamId =
    share?.teamId ?? picked ?? (view?.teams.length === 1 ? (view.teams[0]?.id ?? null) : null);
  const running = share?.state === "active" || share?.state === "paused";
  const membersAtom = teamHostSharing.members(teamId, running ? share : null);
  const members = useAtomValue(membersAtom);
  // What one account began must not go on as another.
  useAtomSubscribe(teamHostSharing.signedInAtom, onClose);
  if (view === null) return null;
  const { label } = view;
  const blocker = sharingBlockerText(view, share, m);
  const addresses = draft ?? view.origins.join("\n");
  const access =
    chosen ??
    (members._tag === "Success"
      ? new Set(members.value.filter(({ shared }) => shared).map(({ userId }) => userId))
      : null);
  const incomplete = running
    ? access === null || (share.state === "active" && chosen === null)
    : !access?.size || (view.first && addresses.trim() === "");

  async function submit(
    current: EnvironmentSharing,
    target: string,
    selected: ReadonlySet<string>,
  ) {
    setStarted(current);
    setBusy(true);
    const problem = await teamHostSharing.save(registry, {
      environmentId,
      share,
      teamId: target,
      addresses,
      chosen: selected,
    });
    setBusy(false);
    setFailure(problem);
    if (problem === null) onClose();
  }

  return (
    <WsConnectSheet
      title={
        share?.state === "active"
          ? gt("Members on {label}", { label })
          : share?.state === "paused"
            ? gt("Confirm sharing {label}", { label })
            : gt("Share {label}", { label })
      }
      onClose={() => (busy ? undefined : onClose())}
      footer={
        blocker === null ? (
          <View className="gap-3">
            {failure ? (
              <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
                {sharingFailureText(failure, m)}
              </Text>
            ) : null}
            <Button
              fullWidth
              tone="primary"
              loading={busy}
              disabled={teamId === null || incomplete}
              label={
                busy
                  ? gt("Working…")
                  : failure
                    ? gt("Try again")
                    : share?.state === "active"
                      ? gt("Save")
                      : share?.state === "paused"
                        ? gt("Confirm")
                        : gt("Share")
              }
              onPress={() => {
                if (teamId !== null && access !== null) void submit(view, teamId, access);
              }}
            />
          </View>
        ) : undefined
      }
    >
      {blocker !== null ? (
        <Text className="text-sm text-foreground">{blocker}</Text>
      ) : (
        <>
          {share ? (
            <Text className="text-sm text-foreground">{shareLineText(share, m)}</Text>
          ) : (
            <>
              <Text className="text-sm">{gt("Team")}</Text>
              <WsConnectActions>
                {view.teams.map(({ id, name }) => (
                  <Button
                    key={id}
                    size="compact"
                    label={name}
                    tone={id === teamId ? "primary" : "secondary"}
                    {...(id === teamId ? { icon: "checkmark" as const } : {})}
                    disabled={busy || failure !== null}
                    onPress={() => {
                      setPicked(id);
                      setChosen(null);
                    }}
                  />
                ))}
              </WsConnectActions>
            </>
          )}
          {teamId !== null ? (
            <MemberList
              result={members}
              running={running}
              selected={access}
              onRetry={() => registry.refresh(membersAtom)}
              disabled={busy}
              onChange={setChosen}
            />
          ) : null}
          {!running && view.first ? (
            addressesOpen || view.origins.length === 0 ? (
              <>
                <WsConnectField
                  label={gt("Addresses")}
                  value={addresses}
                  multiline
                  autoComplete="off"
                  autoCapitalize="none"
                  autoCorrect={false}
                  spellCheck={false}
                  editable={!busy}
                  onChangeText={setDraft}
                />
                <Text className="text-xs text-foreground-muted">
                  {gt(
                    "Members connect through these HTTPS addresses, one per line. To change them later, stop sharing and share again.",
                  )}
                </Text>
              </>
            ) : (
              <WsConnectActions>
                <Button
                  size="compact"
                  label={gt("Addresses")}
                  onPress={() => setAddressesOpen(true)}
                />
              </WsConnectActions>
            )
          ) : null}
          {sharingNotice(view, share, teamId, m).map((line) => (
            <Text key={line} className="text-sm text-warning-foreground">
              {line}
            </Text>
          ))}
        </>
      )}
    </WsConnectSheet>
  );
}

function MemberList({
  result,
  running,
  selected,
  disabled,
  onRetry,
  onChange,
}: {
  readonly result: Atom.Type<ReturnType<typeof teamHostSharing.members>>;
  readonly running: boolean;
  readonly selected: ReadonlySet<string> | null;
  readonly onRetry: () => void;
  readonly disabled: boolean;
  readonly onChange: (chosen: ReadonlySet<string>) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  if (result._tag !== "Success") {
    return result._tag === "Initial" || result.waiting ? (
      <Text className="text-sm text-foreground-muted">{gt("Loading members…")}</Text>
    ) : (
      <>
        <Text className="text-sm text-foreground">{sharingMembersErrorText(result.cause, m)}</Text>
        <WsConnectActions>
          <Button size="compact" label={gt("Check again")} onPress={onRetry} />
        </WsConnectActions>
      </>
    );
  }
  return (
    <SettingsSection
      title={gt("Who gets access")}
      {...(running ? { footer: sharingMembersNote(m) } : {})}
    >
      {result.value.map((member) => (
        <SettingsSwitchRow
          key={member.userId}
          label={formatWsConnectAccountLabel(member)}
          value={selected?.has(member.userId) ?? false}
          disabled={disabled}
          onValueChange={(checked) => {
            const next = new Set(selected);
            if (checked) next.add(member.userId);
            else next.delete(member.userId);
            onChange(next);
          }}
        />
      ))}
    </SettingsSection>
  );
}
