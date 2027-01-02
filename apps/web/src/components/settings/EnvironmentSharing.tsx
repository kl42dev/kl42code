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
  type EnvironmentSharing as SharingView,
  type SharingFailure,
} from "@t3tools/client-runtime/relay/team-host-sharing";
import type { EnvironmentId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import type { Atom } from "effect/reactivity";
import { useContext, useState } from "react";
import { flushSync } from "react-dom";

import { requestConfirmDialog } from "../../confirmDialog";
import { teamHostSharing } from "../../connection/personalHosts";
import { Alert, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";

/** The teams an environment is shared with, for its owner. */
export function EnvironmentSharing({ environmentId }: { readonly environmentId: EnvironmentId }) {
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

  async function confirmStop(view: SharingView, share: EnvironmentShare) {
    const confirmed = await requestConfirmDialog(
      `${gt("Stop sharing {label}?", { label })}\n${stopSharingText(share, view, m)}`,
      { variant: "destructive" },
    );
    if (confirmed === true) await stop(share);
  }

  return (
    <div className="space-y-2 py-3 text-xs">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <p className="text-sm font-medium">{gt("Share with a team")}</p>
          <p className="text-muted-foreground">
            {status === "check-failed"
              ? sharingBlockerText(sharing, null, m)
              : gt(
                  "The members you choose can work on this environment. They all see the same threads.",
                )}
          </p>
        </div>
        {status === "check-failed" ? (
          <Button
            size="xs"
            variant="outline"
            onClick={() => void teamHostSharing.refresh(registry, environmentId)}
          >
            {gt("Check again")}
          </Button>
        ) : (
          <Button
            size="xs"
            variant="outline"
            disabled={stopping}
            aria-label={gt("Share {label} with a team", { label })}
            onClick={() => setOpened({ share: null })}
          >
            {shares.length > 0 ? gt("Share with another team") : gt("Share")}
          </Button>
        )}
      </div>
      {shares.map((share) => (
        <div
          key={share.teamId}
          className="flex flex-wrap items-center justify-between gap-2 border-t border-border/50 pt-2"
        >
          <p className="min-w-0 flex-1 wrap-anywhere">{shareLineText(share, m)}</p>
          <div className="flex flex-wrap gap-2">
            <ShareAction
              share={share}
              disabled={stopping || status !== "ready"}
              onOpen={() => setOpened({ share })}
            />
            <Button
              size="xs"
              variant="outline"
              disabled={stopping}
              onClick={() => void confirmStop(sharing, share)}
            >
              {gt("Stop sharing")}
            </Button>
          </div>
        </div>
      ))}
      {failed ? (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-destructive">
          <p className="min-w-0 flex-1">{sharingFailureText(failed.failure, m)}</p>
          {canFinishStopping(failed.failure) ? (
            <Button
              size="xs"
              variant="outline"
              disabled={stopping}
              onClick={() => void stop(failed.share)}
            >
              {gt("Try again")}
            </Button>
          ) : null}
        </div>
      ) : null}
      {opened ? (
        <ShareEnvironmentDialog
          environmentId={environmentId}
          share={opened.share}
          onClose={() => setOpened(null)}
        />
      ) : null}
    </div>
  );
}

function ShareAction({
  share,
  disabled,
  onOpen,
}: {
  readonly share: EnvironmentShare;
  readonly disabled?: boolean;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  if (share.state === "elsewhere") return null;
  return (
    <Button size="xs" variant="outline" disabled={disabled} onClick={onOpen}>
      {share.state === "active"
        ? gt("Members")
        : share.state === "paused"
          ? gt("Confirm…")
          : gt("Share again")}
    </Button>
  );
}

const pausedShareId = (environmentId: EnvironmentId) => `paused-share-${environmentId}`;

/** Says above the map and the list that shares wait for their owner, and leads to the first. */
export function PausedShares({
  listed,
  onShowList,
}: {
  /** The environments with a row in the list, in its order. */
  readonly listed: ReadonlyArray<EnvironmentId>;
  readonly onShowList: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const paused = useAtomValue(teamHostSharing.pausedAtom);
  if (paused.length === 0) return null;

  function review() {
    const row = listed.find((environmentId) => paused.includes(environmentId));
    if (row === undefined) {
      // This machine and its local ones have no row; they are confirmed under Sharing & access.
      void navigate({ to: "/settings/access", search: { machine: paused[0] } });
      return;
    }
    flushSync(onShowList);
    document.getElementById(pausedShareId(row))?.querySelector("button")?.focus();
  }

  return (
    <div
      role="status"
      className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 text-sm text-warning-foreground sm:px-4"
    >
      <span className="min-w-0 flex-1">
        {gt(
          "{count, plural, one {Sharing is paused on {count} environment until you confirm it.} other {Sharing is paused on {count} environments until you confirm it.}}",
          { count: paused.length },
        )}
      </span>
      <Button size="xs" variant="outline" onClick={review}>
        {gt("Review", { $context: "verb, opens the paused shares" })}
      </Button>
    </div>
  );
}

/** What the owner still has to do about teams that lost access, on the environment's own row. */
export function InactiveShares({ sharing }: { readonly sharing: SharingView }) {
  const m = useMessages();
  const [opened, setOpened] = useState<EnvironmentShare | null>(null);
  const waiting =
    sharing.status === "ready"
      ? sharing.shares.filter(({ state }) => state === "paused" || state === "ended")
      : [];
  return (
    <>
      {waiting.map((share) => (
        <div
          key={share.teamId}
          id={
            share === waiting.find(({ state }) => state === "paused")
              ? pausedShareId(sharing.environmentId)
              : undefined
          }
          className="mt-1 flex flex-wrap items-center gap-2 text-xs"
        >
          <span className="min-w-0 wrap-anywhere text-warning-foreground">
            {shareLineText(share, m)}
          </span>
          <ShareAction share={share} onOpen={() => setOpened(share)} />
        </div>
      ))}
      {opened ? (
        <ShareEnvironmentDialog
          environmentId={sharing.environmentId}
          share={opened}
          onClose={() => setOpened(null)}
        />
      ) : null}
    </>
  );
}

/** Shares with a team, confirms a paused share, or changes who has access through one. */
export function ShareEnvironmentDialog({
  environmentId,
  share: initialShare,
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
  const [share, setShare] = useState(initialShare);
  const [picked, setPicked] = useState<string | null>(null);
  const [chosen, setChosen] = useState<ReadonlySet<string> | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Once started, a share is in the environment's state, so the dialog keeps what it began with.
  const [started, setStarted] = useState<SharingView | null>(null);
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
  const title =
    share?.state === "active"
      ? gt("Members on {label}", { label })
      : share?.state === "paused"
        ? gt("Confirm sharing {label}", { label })
        : gt("Share {label}", { label });

  async function submit(current: SharingView, target: string, selected: ReadonlySet<string>) {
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
    <Dialog open onOpenChange={(open) => (open || busy ? undefined : onClose())}>
      <DialogPopup showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <form
          className="flex min-h-0 min-w-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            if (!busy && teamId !== null && access !== null) void submit(view, teamId, access);
          }}
        >
          <DialogPanel>
            {blocker !== null ? (
              <div className="space-y-3 text-sm">
                <p role="status">{blocker}</p>
                {share === null && view.status === "ready" && view.teams.length === 0
                  ? view.shares
                      .filter(({ administered }) => administered)
                      .map((other) => (
                        <div
                          key={other.teamId}
                          className="flex flex-wrap items-center justify-between gap-2"
                        >
                          <p className="min-w-0 flex-1 wrap-anywhere">{shareLineText(other, m)}</p>
                          <ShareAction share={other} onOpen={() => setShare(other)} />
                        </div>
                      ))
                  : null}
              </div>
            ) : (
              <fieldset disabled={busy} className="min-w-0 space-y-4 text-sm">
                {share ? (
                  <p className="wrap-anywhere">{shareLineText(share, m)}</p>
                ) : (
                  <div className="space-y-1">
                    <p>{gt("Team")}</p>
                    <Select
                      value={teamId ?? ""}
                      disabled={busy || failure !== null}
                      items={view.teams.map(({ id, name }) => ({ value: id, label: name }))}
                      onValueChange={(value) => {
                        setPicked(value);
                        setChosen(null);
                      }}
                    >
                      <SelectTrigger className="w-full min-w-0" aria-label={gt("Team")}>
                        <SelectValue placeholder={gt("Choose a team")} />
                      </SelectTrigger>
                      <SelectPopup>
                        {view.teams.map(({ id, name }) => (
                          <SelectItem key={id} value={id}>
                            {name}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </div>
                )}
                {teamId !== null ? (
                  <MemberList
                    result={members}
                    running={running}
                    selected={access}
                    onRetry={() => registry.refresh(membersAtom)}
                    onChange={setChosen}
                  />
                ) : null}
                {!running && view.first ? (
                  <details open={view.origins.length === 0}>
                    <summary className="cursor-pointer">{gt("Addresses")}</summary>
                    <label className="block space-y-1 pt-2">
                      <span className="text-xs text-muted-foreground">
                        {gt(
                          "Members connect through these HTTPS addresses, one per line. To change them later, stop sharing and share again.",
                        )}
                      </span>
                      <Textarea
                        rows={3}
                        value={addresses}
                        spellCheck={false}
                        autoComplete="off"
                        onChange={(event) => setDraft(event.target.value)}
                      />
                    </label>
                  </details>
                ) : null}
                <Alert variant="warning">
                  <AlertDescription>
                    {sharingNotice(view, share, teamId, m).map((line) => (
                      <p key={line}>{line}</p>
                    ))}
                  </AlertDescription>
                </Alert>
              </fieldset>
            )}
          </DialogPanel>
          <p role="alert" className="px-6 py-3 text-sm text-destructive empty:hidden">
            {failure ? sharingFailureText(failure, m) : null}
          </p>
          <DialogFooter>
            <DialogClose render={<Button size="sm" variant="outline" disabled={busy} />}>
              {blocker === null ? gt("Cancel") : gt("Close")}
            </DialogClose>
            {blocker === null ? (
              <Button type="submit" size="sm" disabled={busy || teamId === null || incomplete}>
                {busy
                  ? gt("Working…")
                  : failure
                    ? gt("Try again")
                    : share?.state === "active"
                      ? gt("Save")
                      : share?.state === "paused"
                        ? gt("Confirm")
                        : gt("Share")}
              </Button>
            ) : null}
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

function MemberList({
  result,
  running,
  selected,
  onRetry,
  onChange,
}: {
  readonly result: Atom.Type<ReturnType<typeof teamHostSharing.members>>;
  readonly running: boolean;
  readonly selected: ReadonlySet<string> | null;
  readonly onRetry: () => void;
  readonly onChange: (chosen: ReadonlySet<string>) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  if (result._tag !== "Success") {
    return result._tag === "Initial" || result.waiting ? (
      <p role="status" className="text-muted-foreground">
        {gt("Loading members…")}
      </p>
    ) : (
      <div className="flex flex-wrap items-center gap-2">
        <p className="min-w-0 flex-1">{sharingMembersErrorText(result.cause, m)}</p>
        <Button size="xs" variant="outline" onClick={onRetry}>
          {gt("Check again")}
        </Button>
      </div>
    );
  }
  return (
    <div className="space-y-1">
      <p>{gt("Who gets access")}</p>
      <div className="max-h-60 overflow-y-auto rounded-lg border">
        {result.value.map((member) => (
          <label
            key={member.userId}
            className="flex cursor-pointer items-center gap-2 px-2.5 py-1.5 not-last:border-b"
          >
            <Checkbox
              checked={selected?.has(member.userId) ?? false}
              onCheckedChange={(checked) => {
                const next = new Set(selected);
                if (checked) next.add(member.userId);
                else next.delete(member.userId);
                onChange(next);
              }}
            />
            <span className="min-w-0 flex-1 truncate">{formatWsConnectAccountLabel(member)}</span>
          </label>
        ))}
      </div>
      {running ? <p className="text-xs text-muted-foreground">{sharingMembersNote(m)}</p> : null}
    </div>
  );
}
