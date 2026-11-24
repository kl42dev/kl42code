import { WsConnectTeamIdentity } from "./WsConnectTeamIdentity";
import {
  formatWsConnectAccountLabel,
  wsConnectLibraryDispositionText,
  wsConnectLibraryFilePreview,
  wsConnectLibraryLinkCount,
  wsConnectTime,
  wsConnectTeamLabels,
  type WsConnectSettingsSession,
} from "@t3tools/client-runtime/relay";
import type {
  ConnectRegistryPackageSummary,
  ConnectRegistryProject,
  ConnectRegistryPullResponse,
  ConnectRegistryRevisionSummary,
  WsConnectClosedLibrary,
  WsConnectClosedLibraryDeletePreview,
  WsConnectClosedLibraryTransferPreview,
} from "@t3tools/contracts/connectRegistry";
import type { LibraryPortableFile } from "@t3tools/contracts/libraryPortable";
import { T, Var, useGT, useMessages } from "gt-react";
import { useRef, useState, useSyncExternalStore } from "react";

import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import {
  useWsConnectCursorList,
  useWsConnectRequest,
  WsConnectIssueMessage,
  WsConnectPagedList,
} from "./WsConnectSettingsParts";

export function WsConnectClosedLibraries({
  settings,
  teamsAvailable,
}: {
  readonly settings: WsConnectSettingsSession;
  readonly teamsAvailable: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [noticeSeen, setNoticeSeen] = useState(false);
  const list = useWsConnectCursorList<WsConnectClosedLibrary>();
  const selected = list.items?.find(
    ({ userId, disposition }) => userId === selectedId && disposition === "kept",
  );
  const load = (more: boolean) =>
    list.load(settings.listClosedLibraries, (page) => page.libraries, more);

  return (
    <section className="space-y-3 border-t border-border pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium">{gt("Closed Libraries")}</h3>
        <Button size="sm" variant="outline" disabled={list.busy} onClick={() => void load(false)}>
          {list.items ? gt("Refresh closed Libraries") : gt("Show closed Libraries")}
        </Button>
      </div>
      <WsConnectIssueMessage issue={list.issue} />
      {list.items?.length === 0 ? (
        <p className="text-sm text-muted-foreground">{gt("No closed Libraries.")}</p>
      ) : null}
      {list.items ? (
        <ul className="divide-y divide-border">
          {list.items.map((library) => (
            <li
              key={library.userId}
              className="flex flex-wrap items-center justify-between gap-2 py-2"
            >
              <div className="min-w-0 text-sm">
                <p className="wrap-anywhere">
                  {formatWsConnectAccountLabel(library)} ·{" "}
                  {wsConnectLibraryDispositionText(library.disposition, m)}
                </p>
                <p className="text-xs text-muted-foreground">
                  {gt("Account closed {time}", { time: wsConnectTime(library.closedAt) })}
                </p>
              </div>
              {library.disposition === "kept" ? (
                <Button
                  size="sm"
                  variant="outline"
                  aria-expanded={selected?.userId === library.userId}
                  aria-label={gt("Review the Library of {username}", {
                    username: formatWsConnectAccountLabel(library),
                  })}
                  onClick={() =>
                    setSelectedId(selected?.userId === library.userId ? null : library.userId)
                  }
                >
                  {selected?.userId === library.userId ? gt("Hide Library") : gt("Review Library")}
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {list.cursor ? (
        <Button variant="outline" size="sm" disabled={list.busy} onClick={() => void load(true)}>
          {gt("Load more")}
        </Button>
      ) : null}
      {selected ? (
        <div
          key={selected.userId}
          className="min-w-0 space-y-4 rounded-lg border border-border p-3"
        >
          <h4 className="wrap-anywhere text-sm font-medium">
            {gt("{username}’s Library", { username: formatWsConnectAccountLabel(selected) })}
          </h4>
          {!noticeSeen ? (
            <p className="text-sm text-muted-foreground">
              {gt(
                "Each time you look inside a closed Library, your access is recorded in the action record.",
              )}
            </p>
          ) : null}
          <ClosedLibraryContents
            settings={settings}
            userId={selected.userId}
            onInspect={() => setNoticeSeen(true)}
          />
          <LibraryDisposition
            library={selected}
            settings={settings}
            teamsAvailable={teamsAvailable}
            onDisposed={(changed) =>
              list.updateItems((items) =>
                items.map((entry) => (entry.userId === changed.userId ? changed : entry)),
              )
            }
            onInspect={() => setNoticeSeen(true)}
          />
        </div>
      ) : null}
    </section>
  );
}

function ClosedLibraryContents({
  settings,
  userId,
  onInspect,
}: {
  readonly settings: WsConnectSettingsSession;
  readonly userId: string;
  readonly onInspect: () => void;
}) {
  const gt = useGT();
  const packages = useWsConnectCursorList<ConnectRegistryPackageSummary>();
  const projects = useWsConnectCursorList<ConnectRegistryProject>();
  const [packageId, setPackageId] = useState<string | null>(null);
  const selected = packages.items?.find((entry) => entry.packageId === packageId);

  function loadPackages(more: boolean) {
    onInspect();
    return packages.load(
      (cursor) => settings.listClosedLibraryPackages(userId, cursor),
      (page) => page.packages,
      more,
    );
  }
  function loadProjects(more: boolean) {
    onInspect();
    return projects.load(
      (cursor) => settings.listClosedLibraryProjects(userId, cursor),
      (page) => page.projects,
      more,
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="outline"
          disabled={packages.busy}
          onClick={() => void loadPackages(false)}
        >
          {packages.items ? gt("Refresh packages") : gt("Look at packages")}
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={projects.busy}
          onClick={() => void loadProjects(false)}
        >
          {projects.items ? gt("Refresh projects") : gt("Look at projects")}
        </Button>
      </div>
      <WsConnectIssueMessage issue={packages.issue ?? projects.issue} />
      {packages.items?.length === 0 ? (
        <p className="text-sm text-muted-foreground">{gt("No packages.")}</p>
      ) : null}
      {packages.items ? (
        <ul className="divide-y divide-border">
          {packages.items.map((entry) => (
            <li
              key={entry.packageId}
              className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm"
            >
              <p className="wrap-anywhere min-w-0">
                {entry.packageId} · {gt("{count} revisions", { count: entry.revisionCount })}
              </p>
              <Button
                size="sm"
                variant="outline"
                aria-expanded={selected?.packageId === entry.packageId}
                onClick={() =>
                  setPackageId(selected?.packageId === entry.packageId ? null : entry.packageId)
                }
              >
                {selected?.packageId === entry.packageId
                  ? gt("Hide revisions")
                  : gt("Review revisions")}
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      {packages.cursor ? (
        <Button
          size="sm"
          variant="outline"
          disabled={packages.busy}
          onClick={() => void loadPackages(true)}
        >
          {gt("Load more packages")}
        </Button>
      ) : null}
      {selected ? (
        <ClosedLibraryRevisions
          key={selected.packageId}
          userId={userId}
          packageId={selected.packageId}
          settings={settings}
        />
      ) : null}
      {projects.items ? (
        <>
          <h5 className="text-sm font-medium">{gt("Projects")}</h5>
          {projects.items.length === 0 ? (
            <p className="text-sm text-muted-foreground">{gt("No projects.")}</p>
          ) : null}
          <ul className="divide-y divide-border">
            {projects.items.map((project) => (
              <li key={project.projectId} className="wrap-anywhere py-2 text-sm">
                {project.name}
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {projects.cursor ? (
        <Button
          size="sm"
          variant="outline"
          disabled={projects.busy}
          onClick={() => void loadProjects(true)}
        >
          {gt("Load more projects")}
        </Button>
      ) : null}
    </div>
  );
}

function ClosedLibraryRevisions({
  settings,
  userId,
  packageId,
}: {
  readonly settings: WsConnectSettingsSession;
  readonly userId: string;
  readonly packageId: string;
}) {
  const gt = useGT();
  const list = useWsConnectCursorList<ConnectRegistryRevisionSummary>();
  const request = useWsConnectRequest();
  const [revision, setRevision] = useState<ConnectRegistryPullResponse | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const load = (more: boolean) =>
    list.load(
      (cursor) => settings.listClosedLibraryRevisions(userId, packageId, cursor),
      (page) => page.revisions,
      more,
    );

  async function openRevision(id: string, button: HTMLButtonElement) {
    const result = await request.run(() =>
      settings.readClosedLibraryRevision(userId, packageId, id),
    );
    if (result.status === "ok") {
      trigger.current = button;
      setRevision(result.value);
    }
  }

  return (
    <div className="min-w-0 space-y-2 border-s-2 border-border ps-3">
      <h5 className="wrap-anywhere text-sm font-medium">
        {gt("Revisions of {packageId}", { packageId })}
      </h5>
      <Button size="sm" variant="outline" disabled={list.busy} onClick={() => void load(false)}>
        {list.items ? gt("Refresh revisions") : gt("Look at revisions")}
      </Button>
      <WsConnectIssueMessage issue={list.issue ?? request.issue} />
      {list.items ? (
        <ul className="divide-y divide-border">
          {list.items.map((entry) => (
            <li
              key={entry.revisionId}
              className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm"
            >
              <p className="min-w-0 wrap-anywhere">
                {entry.name ?? entry.revisionId}
                {entry.version ? ` · ${entry.version}` : ""} · {wsConnectTime(entry.publishedAt)}
              </p>
              <Button
                size="sm"
                variant="outline"
                disabled={request.busy}
                onClick={(event) => void openRevision(entry.revisionId, event.currentTarget)}
              >
                {gt("Open revision")}
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      {list.cursor ? (
        <Button size="sm" variant="outline" disabled={list.busy} onClick={() => void load(true)}>
          {gt("Load more revisions")}
        </Button>
      ) : null}
      <Dialog
        open={revision !== null}
        onOpenChange={(open) => {
          if (!open) setRevision(null);
        }}
      >
        {revision ? (
          <DialogPopup finalFocus={trigger}>
            <DialogHeader>
              <DialogTitle>{gt("Revision files")}</DialogTitle>
              <DialogDescription>{revision.summary.name ?? packageId}</DialogDescription>
            </DialogHeader>
            <DialogPanel>
              <WsConnectPagedList
                items={revision.revision.files}
                renderItem={(file) => <RevisionFile key={file.file.path} file={file} />}
              />
            </DialogPanel>
          </DialogPopup>
        ) : null}
      </Dialog>
    </div>
  );
}

function RevisionFile({ file }: { readonly file: LibraryPortableFile }) {
  const gt = useGT();
  const [preview, setPreview] = useState<
    ReturnType<typeof wsConnectLibraryFilePreview> | undefined
  >();
  return (
    <li className="space-y-2 py-2">
      <p className="wrap-anywhere font-mono text-xs">{file.file.path}</p>
      <Button
        size="sm"
        variant="outline"
        aria-expanded={preview !== undefined}
        onClick={() =>
          setPreview(preview === undefined ? wsConnectLibraryFilePreview(file) : undefined)
        }
      >
        {preview === undefined ? gt("View file") : gt("Hide file")}
      </Button>
      {preview ? (
        <>
          <pre className="max-h-56 overflow-auto wrap-anywhere whitespace-pre-wrap text-xs">
            {preview.text}
          </pre>
          {preview.truncated ? (
            <p className="text-sm text-muted-foreground">
              {gt("Only the beginning of this file is shown.")}
            </p>
          ) : null}
        </>
      ) : preview === null ? (
        <p className="text-sm text-muted-foreground">{gt("This file cannot be shown as text.")}</p>
      ) : null}
    </li>
  );
}

type Review =
  | { readonly kind: "transfer"; readonly plan: WsConnectClosedLibraryTransferPreview }
  | { readonly kind: "delete"; readonly plan: WsConnectClosedLibraryDeletePreview };

function LibraryDisposition({
  library,
  settings,
  teamsAvailable,
  onDisposed,
  onInspect,
}: {
  readonly library: WsConnectClosedLibrary;
  readonly settings: WsConnectSettingsSession;
  readonly teamsAvailable: boolean;
  readonly onDisposed: (library: WsConnectClosedLibrary) => void;
  readonly onInspect: () => void;
}) {
  const gt = useGT();
  const { busy, issue, run } = useWsConnectRequest();
  const [showDestinations, setShowDestinations] = useState(false);
  const { value: membership } = useSyncExternalStore(settings.subscribeTeams, settings.getTeams);
  const teams = membership?.teams ?? [];
  const destinations = showDestinations
    ? teams.filter(({ role, archivedAt }) => role === "admin" && archivedAt === null)
    : null;
  const labelFor = wsConnectTeamLabels(teams);
  const [review, setReview] = useState<Review | null>(null);
  const [changed, setChanged] = useState(false);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const cancel = useRef<HTMLButtonElement>(null);

  const visibility = review?.kind === "transfer" ? review.plan.visibility : null;
  const canConfirm =
    visibility === null || destinations?.some(({ id }) => id === visibility.teamId) === true;
  const transferLabel = visibility
    ? wsConnectTeamLabels([{ id: visibility.teamId, name: visibility.name }, ...teams])(
        visibility.teamId,
      )
    : null;

  async function loadTeams() {
    const result = await run(() => settings.listMyTeams(showDestinations));
    if (result.status === "ok") setShowDestinations(true);
  }

  async function preview(button: HTMLButtonElement, teamId?: string) {
    if (teamId) {
      onInspect();
      const result = await run(() => settings.previewLibraryTransfer(library.userId, teamId));
      if (result.status !== "ok") return;
      setReview({ kind: "transfer", plan: result.value });
    } else {
      const result = await run(() => settings.previewLibraryDelete(library.userId));
      if (result.status !== "ok") return;
      setReview({ kind: "delete", plan: result.value });
    }
    trigger.current = button;
    setChanged(false);
  }

  async function confirm() {
    if (!review || !canConfirm) return;
    if (review.kind === "transfer") {
      const result = await run(() =>
        settings.transferLibrary(
          library.userId,
          review.plan.visibility.teamId,
          review.plan.confirmation,
        ),
      );
      if (result.status !== "ok") return;
      if (result.value.outcome === "reviewAgain") {
        setReview({ kind: "transfer", plan: result.value.preview });
        setChanged(true);
        return;
      }
      onDisposed(result.value.result.library);
    } else {
      const result = await run(() =>
        settings.deleteLibrary(library.userId, review.plan.confirmation),
      );
      if (result.status !== "ok") return;
      if (result.value.outcome === "reviewAgain") {
        setReview({ kind: "delete", plan: result.value.preview });
        setChanged(true);
        return;
      }
      onDisposed(result.value.result.library);
    }
    setReview(null);
  }

  return (
    <div className="space-y-2 border-t border-border pt-3">
      <div className="flex flex-wrap gap-2">
        {teamsAvailable ? (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void loadTeams()}>
            {destinations ? gt("Refresh destination teams") : gt("Choose a team to transfer to")}
          </Button>
        ) : null}
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={(event) => void preview(event.currentTarget)}
        >
          {gt("Preview deletion")}
        </Button>
      </div>
      {review === null ? <WsConnectIssueMessage issue={issue} /> : null}
      {destinations?.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {gt("You need to administer an active team to transfer this Library.")}
        </p>
      ) : null}
      {destinations ? (
        <WsConnectPagedList
          items={destinations}
          renderItem={(team) => (
            <li
              key={team.id}
              className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm"
            >
              <span className="wrap-anywhere min-w-0">
                <WsConnectTeamIdentity {...labelFor(team.id)} />
              </span>
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={(event) => void preview(event.currentTarget, team.id)}
              >
                {gt("Preview transfer")}
              </Button>
            </li>
          )}
        />
      ) : null}
      <Dialog
        open={review !== null}
        onOpenChange={(open) => {
          if (!open && !busy) setReview(null);
        }}
      >
        {review ? (
          <DialogPopup initialFocus={cancel} finalFocus={trigger} showCloseButton={false}>
            <DialogHeader>
              <DialogTitle>
                {review.kind === "transfer" ? gt("Transfer Library") : gt("Delete Library")}
              </DialogTitle>
              <DialogDescription>
                {review.kind === "transfer" && transferLabel ? (
                  <T>
                    <Var>
                      <WsConnectTeamIdentity {...transferLabel} />
                    </Var>
                    ’s <Var>{review.plan.visibility.memberCount}</Var> active members will be able
                    to see this Library.
                  </T>
                ) : review.kind === "delete" ? (
                  gt(
                    "This permanently deletes {revisions} revisions and {projects} projects. It cannot be undone.",
                    { revisions: review.plan.revisions, projects: review.plan.projects },
                  )
                ) : null}
              </DialogDescription>
            </DialogHeader>
            <DialogPanel>
              {changed ? (
                <p role="status" className="text-sm">
                  {gt("The Library changed. Review the updated preview before confirming.")}
                </p>
              ) : null}
              <WsConnectIssueMessage
                issue={issue ?? (canConfirm ? null : { code: "libraryAccessDenied" })}
              />
              {review.kind === "transfer" ? <TransferDetails plan={review.plan} /> : null}
              <p className="text-sm">
                {gt("{count} project links will be removed. Copies on other devices are kept.", {
                  count: wsConnectLibraryLinkCount(review.plan.placementsToUnlink),
                })}
              </p>
              {review.kind === "transfer" && review.plan.placementsToUnlink.length > 0 ? (
                <WsConnectPagedList
                  items={review.plan.placementsToUnlink}
                  renderItem={(item) => (
                    <li
                      key={JSON.stringify([
                        item.projectId,
                        item.environmentId,
                        item.localProjectId,
                      ])}
                      className="wrap-anywhere py-1 text-xs"
                    >
                      {gt("{project} on {device} ({copy})", {
                        project: item.projectId,
                        device: item.environmentId,
                        copy: item.localProjectId,
                      })}
                    </li>
                  )}
                />
              ) : null}
            </DialogPanel>
            <DialogFooter>
              <DialogClose
                render={<Button size="sm" variant="outline" ref={cancel} disabled={busy} />}
              >
                {gt("Cancel")}
              </DialogClose>
              <Button
                size="sm"
                variant={review.kind === "transfer" ? "default" : "destructive"}
                disabled={busy || !canConfirm}
                onClick={() => void confirm()}
              >
                {review.kind === "transfer" ? gt("Transfer Library") : gt("Delete permanently")}
              </Button>
            </DialogFooter>
          </DialogPopup>
        ) : null}
      </Dialog>
    </div>
  );
}

function TransferDetails({ plan }: { readonly plan: WsConnectClosedLibraryTransferPreview }) {
  const gt = useGT();
  return (
    <>
      <h5 className="text-sm font-medium">
        {gt("Revisions to transfer ({count})", { count: plan.revisions.length })}
      </h5>
      <WsConnectPagedList
        items={plan.revisions}
        renderItem={(entry) => (
          <li key={entry.revisionId} className="wrap-anywhere py-1 text-xs">
            {entry.name ?? entry.packageId} · {entry.version ?? entry.revisionId} ·{" "}
            {entry.action === "move" ? gt("Move") : gt("Already in the destination")}
          </li>
        )}
      />
      <h5 className="text-sm font-medium">
        {gt("Projects to transfer ({count})", { count: plan.projects.length })}
      </h5>
      <WsConnectPagedList
        items={plan.projects}
        renderItem={(entry) => (
          <li key={entry.projectId} className="wrap-anywhere py-1 text-xs">
            {entry.name}
          </li>
        )}
      />
    </>
  );
}
