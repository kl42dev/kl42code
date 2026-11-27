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
import { T, Var, useGT, useMessages } from "gt-react-native";
import { useState, useSyncExternalStore } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import {
  useWsConnectCursorList,
  useWsConnectRequest,
  WsConnectActions,
  WsConnectIssueMessage,
  WsConnectPagedList,
  WsConnectRow,
  WsConnectSection,
  WsConnectSheet,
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
    <WsConnectSection
      title={gt("Closed Libraries")}
      actions={
        <Button
          size="compact"
          label={list.items ? gt("Refresh closed Libraries") : gt("Show closed Libraries")}
          loading={list.busy}
          onPress={() => void load(false)}
        />
      }
    >
      <WsConnectIssueMessage issue={list.issue} />
      {list.items?.length === 0 ? (
        <Text className="text-sm text-foreground-muted">{gt("No closed Libraries.")}</Text>
      ) : null}
      {list.items?.map((library) => (
        <WsConnectRow key={library.userId}>
          <Text className="text-sm">
            {formatWsConnectAccountLabel(library)} ·{" "}
            {wsConnectLibraryDispositionText(library.disposition, m)}
          </Text>
          <Text className="text-xs text-foreground-muted">
            {gt("Account closed {time}", { time: wsConnectTime(library.closedAt) })}
          </Text>
          {library.disposition === "kept" ? (
            <Button
              size="compact"
              label={
                selected?.userId === library.userId ? gt("Hide Library") : gt("Review Library")
              }
              accessibilityLabel={gt("Review the Library of {username}", {
                username: formatWsConnectAccountLabel(library),
              })}
              onPress={() =>
                setSelectedId(selected?.userId === library.userId ? null : library.userId)
              }
            />
          ) : null}
        </WsConnectRow>
      ))}
      {list.cursor ? (
        <Button
          size="compact"
          label={gt("Load more")}
          loading={list.busy}
          onPress={() => void load(true)}
        />
      ) : null}
      {selected ? (
        <View key={selected.userId} className="gap-3 rounded-xl border border-border-subtle p-3">
          <Text accessibilityRole="header" className="text-sm font-t3-semibold">
            {gt("{username}’s Library", { username: formatWsConnectAccountLabel(selected) })}
          </Text>
          {!noticeSeen ? (
            <Text className="text-sm text-foreground-muted">
              {gt(
                "Each time you look inside a closed Library, your access is recorded in the action record.",
              )}
            </Text>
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
        </View>
      ) : null}
    </WsConnectSection>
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
    <View className="gap-3">
      <WsConnectActions>
        <Button
          size="compact"
          label={packages.items ? gt("Refresh packages") : gt("Look at packages")}
          loading={packages.busy}
          onPress={() => void loadPackages(false)}
        />
        <Button
          size="compact"
          label={projects.items ? gt("Refresh projects") : gt("Look at projects")}
          loading={projects.busy}
          onPress={() => void loadProjects(false)}
        />
      </WsConnectActions>
      <WsConnectIssueMessage issue={packages.issue ?? projects.issue} />
      {packages.items?.length === 0 ? (
        <Text className="text-sm text-foreground-muted">{gt("No packages.")}</Text>
      ) : null}
      {packages.items?.map((entry) => (
        <WsConnectRow key={entry.packageId}>
          <Text className="text-sm">
            {entry.packageId} · {gt("{count} revisions", { count: entry.revisionCount })}
          </Text>
          <Button
            size="compact"
            label={
              selected?.packageId === entry.packageId
                ? gt("Hide revisions")
                : gt("Review revisions")
            }
            onPress={() =>
              setPackageId(selected?.packageId === entry.packageId ? null : entry.packageId)
            }
          />
        </WsConnectRow>
      ))}
      {packages.cursor ? (
        <Button
          size="compact"
          label={gt("Load more packages")}
          loading={packages.busy}
          onPress={() => void loadPackages(true)}
        />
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
          <Text accessibilityRole="header" className="text-sm font-t3-semibold">
            {gt("Projects")}
          </Text>
          {projects.items.length === 0 ? (
            <Text className="text-sm text-foreground-muted">{gt("No projects.")}</Text>
          ) : null}
          {projects.items.map((project) => (
            <Text key={project.projectId} className="text-sm">
              {project.name}
            </Text>
          ))}
        </>
      ) : null}
      {projects.cursor ? (
        <Button
          size="compact"
          label={gt("Load more projects")}
          loading={projects.busy}
          onPress={() => void loadProjects(true)}
        />
      ) : null}
    </View>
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
  const load = (more: boolean) =>
    list.load(
      (cursor) => settings.listClosedLibraryRevisions(userId, packageId, cursor),
      (page) => page.revisions,
      more,
    );

  async function openRevision(id: string) {
    const result = await request.run(() =>
      settings.readClosedLibraryRevision(userId, packageId, id),
    );
    if (result.status === "ok") setRevision(result.value);
  }

  return (
    <View className="gap-2 border-s-2 border-border-subtle ps-3">
      <Text accessibilityRole="header" className="text-sm font-t3-semibold">
        {gt("Revisions of {packageId}", { packageId })}
      </Text>
      <Button
        size="compact"
        label={list.items ? gt("Refresh revisions") : gt("Look at revisions")}
        loading={list.busy}
        onPress={() => void load(false)}
      />
      <WsConnectIssueMessage issue={list.issue ?? request.issue} />
      {list.items?.map((entry) => (
        <WsConnectRow key={entry.revisionId}>
          <Text className="text-sm">
            {entry.name ?? entry.revisionId}
            {entry.version ? ` · ${entry.version}` : ""} · {wsConnectTime(entry.publishedAt)}
          </Text>
          <Button
            size="compact"
            label={gt("Open revision")}
            disabled={request.busy}
            onPress={() => void openRevision(entry.revisionId)}
          />
        </WsConnectRow>
      ))}
      {list.cursor ? (
        <Button
          size="compact"
          label={gt("Load more revisions")}
          loading={list.busy}
          onPress={() => void load(true)}
        />
      ) : null}
      {revision ? (
        <WsConnectSheet title={gt("Revision files")} onClose={() => setRevision(null)}>
          <Text className="text-sm">{revision.summary.name ?? packageId}</Text>
          <WsConnectPagedList
            items={revision.revision.files}
            renderItem={(file) => <RevisionFile key={file.file.path} file={file} />}
          />
        </WsConnectSheet>
      ) : null}
    </View>
  );
}

function RevisionFile({ file }: { readonly file: LibraryPortableFile }) {
  const gt = useGT();
  const [preview, setPreview] = useState<
    ReturnType<typeof wsConnectLibraryFilePreview> | undefined
  >();
  return (
    <WsConnectRow>
      <Text className="font-mono text-xs">{file.file.path}</Text>
      <Button
        size="compact"
        label={preview === undefined ? gt("View file") : gt("Hide file")}
        onPress={() =>
          setPreview(preview === undefined ? wsConnectLibraryFilePreview(file) : undefined)
        }
      />
      {preview ? (
        <>
          <Text selectable className="font-mono text-xs">
            {preview.text}
          </Text>
          {preview.truncated ? (
            <Text className="text-sm text-foreground-muted">
              {gt("Only the beginning of this file is shown.")}
            </Text>
          ) : null}
        </>
      ) : preview === null ? (
        <Text className="text-sm text-foreground-muted">
          {gt("This file cannot be shown as text.")}
        </Text>
      ) : null}
    </WsConnectRow>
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

  async function preview(teamId?: string) {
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
    <View className="gap-2 border-t border-border-subtle pt-3">
      <WsConnectActions>
        {teamsAvailable ? (
          <Button
            size="compact"
            label={
              destinations ? gt("Refresh destination teams") : gt("Choose a team to transfer to")
            }
            disabled={busy}
            onPress={() => void loadTeams()}
          />
        ) : null}
        <Button
          size="compact"
          label={gt("Preview deletion")}
          disabled={busy}
          onPress={() => void preview()}
        />
      </WsConnectActions>
      {review === null ? <WsConnectIssueMessage issue={issue} /> : null}
      {destinations?.length === 0 ? (
        <Text className="text-sm text-foreground-muted">
          {gt("You need to administer an active team to transfer this Library.")}
        </Text>
      ) : null}
      {destinations ? (
        <WsConnectPagedList
          items={destinations}
          renderItem={(team) => (
            <WsConnectRow key={team.id}>
              <Text className="text-sm">
                <WsConnectTeamIdentity {...labelFor(team.id)} />
              </Text>
              <Button
                size="compact"
                label={gt("Preview transfer")}
                disabled={busy}
                onPress={() => void preview(team.id)}
              />
            </WsConnectRow>
          )}
        />
      ) : null}
      {review ? (
        <WsConnectSheet
          title={review.kind === "transfer" ? gt("Transfer Library") : gt("Delete Library")}
          onClose={() => {
            if (!busy) setReview(null);
          }}
        >
          <Text className="text-sm">
            {review.kind === "transfer" && transferLabel ? (
              <T>
                <Var>
                  <WsConnectTeamIdentity {...transferLabel} />
                </Var>
                ’s <Var>{review.plan.visibility.memberCount}</Var> active members will be able to
                see this Library.
              </T>
            ) : review.kind === "delete" ? (
              gt(
                "This permanently deletes {revisions} revisions and {projects} projects. It cannot be undone.",
                { revisions: review.plan.revisions, projects: review.plan.projects },
              )
            ) : null}
          </Text>
          {changed ? (
            <Text accessibilityLiveRegion="polite" className="text-sm">
              {gt("The Library changed. Review the updated preview before confirming.")}
            </Text>
          ) : null}
          <WsConnectIssueMessage
            issue={issue ?? (canConfirm ? null : { code: "libraryAccessDenied" })}
          />
          {review.kind === "transfer" ? <TransferDetails plan={review.plan} /> : null}
          <Text className="text-sm">
            {gt("{count} project links will be removed. Copies on other devices are kept.", {
              count: wsConnectLibraryLinkCount(review.plan.placementsToUnlink),
            })}
          </Text>
          {review.kind === "transfer" && review.plan.placementsToUnlink.length > 0 ? (
            <WsConnectPagedList
              items={review.plan.placementsToUnlink}
              renderItem={(item) => (
                <Text
                  key={JSON.stringify([item.projectId, item.environmentId, item.localProjectId])}
                  className="text-xs"
                >
                  {gt("{project} on {device} ({copy})", {
                    project: item.projectId,
                    device: item.environmentId,
                    copy: item.localProjectId,
                  })}
                </Text>
              )}
            />
          ) : null}
          <WsConnectActions>
            <Button label={gt("Cancel")} disabled={busy} onPress={() => setReview(null)} />
            <Button
              label={review.kind === "transfer" ? gt("Transfer Library") : gt("Delete permanently")}
              tone={review.kind === "transfer" ? "primary" : "danger"}
              loading={busy}
              disabled={!canConfirm}
              onPress={() => void confirm()}
            />
          </WsConnectActions>
        </WsConnectSheet>
      ) : null}
    </View>
  );
}

function TransferDetails({ plan }: { readonly plan: WsConnectClosedLibraryTransferPreview }) {
  const gt = useGT();
  return (
    <>
      <Text accessibilityRole="header" className="text-sm font-t3-semibold">
        {gt("Revisions to transfer ({count})", { count: plan.revisions.length })}
      </Text>
      <WsConnectPagedList
        items={plan.revisions}
        renderItem={(entry) => (
          <Text key={entry.revisionId} className="text-xs">
            {entry.name ?? entry.packageId} · {entry.version ?? entry.revisionId} ·{" "}
            {entry.action === "move" ? gt("Move") : gt("Already in the destination")}
          </Text>
        )}
      />
      <Text accessibilityRole="header" className="text-sm font-t3-semibold">
        {gt("Projects to transfer ({count})", { count: plan.projects.length })}
      </Text>
      <WsConnectPagedList
        items={plan.projects}
        renderItem={(entry) => (
          <Text key={entry.projectId} className="text-xs">
            {entry.name}
          </Text>
        )}
      />
    </>
  );
}
