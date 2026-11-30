import type { SkillsTab } from "@t3tools/client-runtime/skillsManager";
import { Link } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { useId, useRef } from "react";

import { useHasConnectRegistryPublicConfig } from "../../cloud/wsConnect";
import { useStableCallback } from "../../hooks/useStableCallback";
import { formatProviderDriverKindLabel } from "../../providerModels";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SkillsDetailPanel } from "./SkillsDetailPanel";
import { SkillsAction, useSkillsFeedback, useSkillsReason } from "./SkillsFeedback";
import { SkillsCreateForm } from "./SkillsFiles";
import { skillsTabLabels } from "./SkillsPins";
import { isSkillsConnectSignedOut, SkillsRows } from "./SkillsRows";
import { SkillsSources } from "./SkillsSources";
import { useSkillsManager, type SkillsTarget, type SkillsViewProps } from "./useSkillsManager";

const tabs: readonly SkillsTab[] = ["thread", "project", "environment", "library", "connect"];

export function SkillsManager(props: SkillsTarget & { readonly visible?: boolean }) {
  // Route changes release the previous target before a new target can accept actions.
  const key = JSON.stringify([props.context, props.groupProjectIds, props.draftInstanceId]);
  return <SkillsView key={key} {...props} />;
}

function SkillsView({ visible = true, ...target }: SkillsTarget & { readonly visible?: boolean }) {
  const gt = useGT();
  const m = useMessages();
  const { adapter, snapshot } = useSkillsManager(target, visible);
  const titleId = useId();
  const opener = useRef<HTMLElement | null>(null);
  const resultsHeading = useRef<HTMLHeadingElement | null>(null);
  const registryConfigured = useHasConnectRegistryPublicConfig();
  const { detail, launch, packageTools, tab, window: pageWindow } = snapshot;
  const inventory = tab === "thread" || tab === "project" || tab === "environment";
  const showDetail =
    detail?.kind === "package"
      ? detail.target.kind === "local" || registryConfigured
      : detail !== null || (packageTools && (tab !== "connect" || registryConfigured));
  const restoreFocusOnClose = useStableCallback((panel: HTMLDivElement | null) => {
    if (panel) return;
    queueMicrotask(() => {
      if (document.activeElement !== document.body || !resultsHeading.current?.isConnected) return;
      const previous = opener.current;
      (previous?.isConnected ? previous : resultsHeading.current).focus();
      if (document.activeElement === document.body) resultsHeading.current.focus();
    });
  });
  return (
    <section
      hidden={!visible}
      aria-label={gt("Skills")}
      className="@container min-w-0 space-y-4"
      onClickCapture={(event) => {
        if (!(event.target instanceof Element)) return;
        const trigger = event.target.closest<HTMLElement>("[data-skills-detail-trigger]");
        if (trigger) opener.current = trigger;
      }}
    >
      <div className="flex min-w-0 flex-wrap gap-1" role="group" aria-label={gt("Skills views")}>
        {tabs
          .filter(
            (entry) =>
              entry === tab ||
              (entry === "thread"
                ? launch.thread !== null
                : entry === "project"
                  ? launch.project !== null || launch.choices.length > 0
                  : true),
          )
          .map((entry) => (
            <Button
              key={entry}
              size="sm-multiline"
              variant={tab === entry ? "secondary" : "ghost"}
              aria-pressed={tab === entry}
              onClick={() => adapter.setTab(entry)}
            >
              {m(skillsTabLabels[entry])}
            </Button>
          ))}
      </div>
      {launch.choices.length > 0 ? (
        <div className="min-w-0 max-w-lg">
          <Select
            value={launch.project?.projectId ?? null}
            onValueChange={(id) => {
              if (id) adapter.selectProject(id);
            }}
          >
            <SelectTrigger aria-label={gt("Choose project checkout")}>
              <SelectValue placeholder={gt("Choose project checkout")}>
                {launch.project?.workspaceRoot}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {launch.choices.map((project) => (
                <SelectItem key={project.projectId} value={project.projectId}>
                  <span className="wrap-anywhere">{project.workspaceRoot}</span>
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
      ) : null}
      {launch.project && tab !== "environment" ? (
        <div className="min-w-0 space-y-1 text-sm wrap-anywhere text-muted-foreground">
          <p>
            {gt("Registered checkout")} · {launch.project.workspaceRoot}
          </p>
          {launch.checkout === "worktree" ? (
            <p>
              {gt("Thread worktree")} · {launch.cwd}
            </p>
          ) : null}
        </div>
      ) : null}
      <SkillsControls
        adapter={adapter}
        snapshot={snapshot}
        registryConfigured={registryConfigured}
      />
      <div hidden={!inventory || !launch.inventoryTarget}>
        <SkillsCreateForm
          key={JSON.stringify([tab, snapshot.context.draftProjectId])}
          adapter={adapter}
          snapshot={snapshot}
        />
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <div className="min-w-0 flex-1 basis-48">
          <Input
            size="sm"
            type="search"
            aria-label={gt("Search skills")}
            placeholder={gt("Search skills")}
            value={snapshot.query}
            onChange={(event) => adapter.setQuery(event.target.value)}
          />
        </div>
        <Button size="sm" variant="outline" onClick={adapter.refresh}>
          {gt("Refresh")}
        </Button>
      </div>
      {snapshot.query.trim() ? (
        <p className="text-xs text-muted-foreground">
          {gt("Search covers loaded results from the sources shown below.")}
        </p>
      ) : null}
      <SkillsSources adapter={adapter} snapshot={snapshot} />
      <div
        className={
          showDetail
            ? "grid min-w-0 gap-4 @min-[46rem]:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]"
            : "min-w-0"
        }
      >
        {showDetail ? (
          <div ref={restoreFocusOnClose} className="min-w-0 @min-[46rem]:order-2">
            <SkillsDetailPanel adapter={adapter} snapshot={snapshot} />
          </div>
        ) : null}
        <section aria-labelledby={titleId} className="min-w-0 space-y-2 @min-[46rem]:order-1">
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 border-b border-border pb-2">
            <h2 id={titleId} ref={resultsHeading} tabIndex={-1} className="font-semibold">
              {gt("Results")}
            </h2>
            {pageWindow > 0 ? (
              <Button size="sm" variant="outline" onClick={adapter.backToFirstResults}>
                {gt("Back to first results")}
              </Button>
            ) : null}
          </div>
          <SkillsRows adapter={adapter} snapshot={snapshot} />
        </section>
      </div>
    </section>
  );
}

function SkillsControls({
  adapter,
  snapshot,
  registryConfigured,
}: SkillsViewProps & { registryConfigured: boolean }) {
  const gt = useGT();
  const reason = useSkillsReason();
  const feedback = useSkillsFeedback();
  const { tab, launch, pins, permissions, paused, busy, packageTools } = snapshot;
  const pinTab = tab === "thread" || tab === "project" || tab === "environment" ? tab : null;
  const canReadPins =
    pinTab === "thread"
      ? launch.thread !== null
      : pinTab === "project"
        ? launch.project !== null
        : launch.inventoryTarget !== null;
  const drivers = [
    ...new Set([
      ...(snapshot.context.requestedDriver ? [snapshot.context.requestedDriver] : []),
      ...(snapshot.sourceProgress.inventory?.inventory?.instances.map(
        (instance) => instance.driver,
      ) ?? []),
    ]),
  ];
  const connect = snapshot.teams.find(
    (entry) => entry.ref.scope === "private" && entry.status === "ready",
  );
  const localTools =
    permissions.list ||
    permissions.inspect ||
    permissions.readRevision ||
    permissions.inspectCheckout ||
    permissions.previewTransfer ||
    permissions.importRevision ||
    permissions.inspectSource;
  const blocked = !launch.inventoryTarget ? reason("unavailable") : reason("denied");
  return (
    <>
      {pinTab && (paused || pins.configured.length > 0) ? (
        <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm">
          {paused ? (
            <>
              <Badge size="sm" variant="warning">
                {gt("Paused")}
              </Badge>
              <span>{gt("Configured pins stay saved while Active prompts is off.")}</span>
              <Button
                render={
                  <Link
                    to="/settings/labs"
                    hash="active-prompts-beta"
                    search={{
                      project: undefined,
                      checkout: undefined,
                      machine: snapshot.context.environmentId,
                    }}
                  />
                }
                size="xs"
                variant="ghost"
              >
                {gt("Open Labs")}
              </Button>
            </>
          ) : null}
          {pins.configured.length > 0 ? (
            <span className="min-w-0 wrap-anywhere">{pins.configured.join(", ")}</span>
          ) : null}
        </div>
      ) : null}
      <div className="flex min-w-0 flex-wrap items-start gap-2">
        {pinTab ? (
          <SkillsAction
            opensDetail
            reason={canReadPins ? undefined : blocked}
            onClick={() => void adapter.openPins(pinTab).then(feedback)}
          >
            {gt("Active prompt pins")}
          </SkillsAction>
        ) : null}
        {tab === "project" &&
        launch.project &&
        drivers.length > 0 &&
        permissions.getProjectHarnessPins ? (
          <Menu>
            <MenuTrigger render={<Button size="sm" variant="outline" />}>
              {gt("Harness pins")}
            </MenuTrigger>
            <MenuPopup>
              {drivers.map((driver) => (
                <MenuItem
                  key={driver}
                  data-skills-detail-trigger
                  onClick={() => void adapter.openPins("driver", driver).then(feedback)}
                >
                  {formatProviderDriverKindLabel(driver)}
                </MenuItem>
              ))}
            </MenuPopup>
          </Menu>
        ) : null}
        {tab === "thread" && launch.thread ? (
          <SkillsAction
            opensDetail
            reason={permissions.readThreadInstructions ? undefined : blocked}
            onClick={() => void adapter.openInstructions().then(feedback)}
          >
            {gt("T3 instructions")}
          </SkillsAction>
        ) : null}
        {launch.project && tab !== "environment" && tab !== "connect" ? (
          <SkillsAction opensDetail onClick={() => void adapter.openCheckout(false).then(feedback)}>
            {gt("Inspect checkout pin")}
          </SkillsAction>
        ) : null}
        {!packageTools && (tab !== "connect" || registryConfigured) ? (
          <SkillsAction
            opensDetail
            reason={
              tab === "connect" && isSkillsConnectSignedOut(snapshot)
                ? reason("signed-out")
                : busy
                  ? reason("busy")
                  : (tab === "connect" ? !connect : !localTools)
                    ? blocked
                    : undefined
            }
            onClick={() =>
              adapter.openPackageTools(undefined, tab === "connect" ? connect?.ref : undefined)
            }
          >
            {gt("Package tools")}
          </SkillsAction>
        ) : null}
        {tab === "connect" && snapshot.teamsStatus === "idle" ? (
          <Button render={<Link to="/settings/ws-connect" />} size="xs" variant="ghost">
            {gt("Open WS Connect")}
          </Button>
        ) : null}
      </div>
    </>
  );
}
