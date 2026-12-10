import type { SkillsFileOpenTarget } from "@t3tools/client-runtime/state/skillsManager";
import { T, useGT, useLocale, useMessages, Var } from "gt-react";
import { useId, useRef } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import { Input } from "../ui/input";
import { SkillsControls } from "./SkillsControls";
import { SkillsDetailPanel } from "./SkillsDetailPanel";
import {
  SkillsAction,
  SkillsDisabledReason,
  SkillsReceipt,
  useSkillsReason,
  useSkillsFeedback,
  useSkillsOperationAction,
} from "./SkillsFeedback";
import { SkillsCreateForm } from "./SkillsCreateForm";
import { SkillsConfiguredPins, skillsTabLabels } from "./SkillsPins";
import { operationHistoryLabel, SkillsOperationOffers } from "./SkillsOperation";
import { SkillsRows, SkillsUnlistedPlacements, useSkillSpaceLabel } from "./SkillsRows";
import { SkillsSources } from "./SkillsSources";
import { useSkillsManager, type SkillsTarget, type SkillsViewProps } from "./useSkillsManager";

export function SkillsManager({
  visible = true,
  onOpenFile,
  ...hostTarget
}: SkillsTarget & {
  readonly visible?: boolean;
  readonly onOpenFile?: ((target: SkillsFileOpenTarget) => void) | undefined;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const { adapter, snapshot } = useSkillsManager(hostTarget, visible);
  const resultsId = useId();
  const searchReasonId = useId();
  const opener = useRef<HTMLElement | null>(null);
  const resultsHeading = useRef<HTMLHeadingElement | null>(null);
  const { detail, target, controls, operation, operationHistory, reopenLocalTools } = snapshot;
  const hasPane = Boolean(operation || operationHistory || detail);
  const countFormat = new Intl.NumberFormat(useLocale());
  const feedback = useSkillsFeedback();
  const runOperation = useSkillsOperationAction(adapter);
  const history = controls.openOperationHistory;
  const showHistory =
    history && history.reason !== "unsupported" && !operation && !operationHistory;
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
        if (trigger && !trigger.closest("[data-skills-detail-panel]")) opener.current = trigger;
      }}
    >
      <div
        className="flex min-w-0 flex-wrap items-start gap-1"
        role="group"
        aria-label={gt("Skills views")}
      >
        {snapshot.tabs.map(({ id, available, selected, select, count }) =>
          available ? (
            <SkillsAction
              key={id}
              capability={select}
              variant={selected ? "secondary" : "ghost"}
              pressed={selected}
              onClick={() => adapter.setTab(id)}
            >
              {resolve(skillsTabLabels[id])}
              {count ? (
                <>
                  {" "}
                  ·{" "}
                  {count.kind === "loaded" && count.more
                    ? gt("{count}+", { count: countFormat.format(count.value) })
                    : countFormat.format(count.value)}
                </>
              ) : null}
            </SkillsAction>
          ) : null,
        )}
      </div>
      <p className="text-sm wrap-anywhere text-muted-foreground">
        {gt("Environment")} · {target.environmentLabel}
        {target.project?.title ? <> · {target.project.title}</> : null}
      </p>
      <SkillsProjectChoices adapter={adapter} snapshot={snapshot} />
      {target.project ? (
        <div className="text-sm wrap-anywhere text-muted-foreground">
          <p>
            {gt("Registered checkout")} · {target.project.workspaceRoot}
          </p>
          {target.checkout?.kind === "worktree" ? (
            <p>
              {gt("Thread worktree")} · {target.checkout.path}
            </p>
          ) : null}
        </div>
      ) : null}
      <SkillsControls adapter={adapter} snapshot={snapshot} />
      <div className="flex flex-wrap items-start gap-2 empty:hidden">
        {snapshot.scopeOperations?.length ? (
          <SkillsOperationOffers offers={snapshot.scopeOperations} adapter={adapter} />
        ) : null}
        {showHistory ? (
          <SkillsAction
            capability={history}
            opensDetail
            onClick={() => runOperation(adapter.openOperationHistory)}
          >
            {resolve(operationHistoryLabel)}
          </SkillsAction>
        ) : null}
        {reopenLocalTools ? (
          <SkillsAction
            capability={reopenLocalTools.capability}
            opensDetail
            onClick={() => feedback(adapter.reopenLocalTools())}
          >
            <T>
              Reopen Package tools for{" "}
              <Var>
                <bdi dir="auto">{reopenLocalTools.displayName}</bdi>
              </Var>
            </T>
          </SkillsAction>
        ) : null}
      </div>
      <SkillsConnectLaunchBanner adapter={adapter} snapshot={snapshot} />
      <div hidden={snapshot.tab === "library" || snapshot.tab === "connect"}>
        <SkillsCreateForm
          adapter={adapter}
          snapshot={snapshot}
          preferredInstance={hostTarget.draftInstanceId}
        />
      </div>
      <div className="flex min-w-0 flex-wrap items-start gap-2">
        <div className="min-w-0 flex-1 basis-48 space-y-1">
          <Input
            size="sm"
            type="search"
            aria-label={gt("Search skills")}
            aria-describedby={controls.search.enabled ? undefined : searchReasonId}
            placeholder={gt("Search skills")}
            value={snapshot.query}
            readOnly={!controls.search.enabled}
            onChange={(event) => adapter.setQuery(event.currentTarget.value)}
          />
          <SkillsDisabledReason id={searchReasonId} capability={controls.search} />
        </div>
        <SkillsAction size="sm" capability={controls.refresh} onClick={adapter.refresh}>
          {gt("Refresh")}
        </SkillsAction>
      </div>
      {snapshot.query.trim() ? (
        <p className="text-xs text-muted-foreground">
          {gt("Search covers loaded results from the sources shown below.")}
        </p>
      ) : null}
      <SkillsSources adapter={adapter} snapshot={snapshot} />
      <SkillsReceipt adapter={adapter} snapshot={snapshot} />
      <div
        className={
          hasPane
            ? "grid min-w-0 gap-4 @min-[46rem]:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]"
            : "min-w-0"
        }
      >
        {hasPane ? (
          <div
            ref={restoreFocusOnClose}
            data-skills-detail-panel
            className="min-w-0 @min-[46rem]:order-2"
          >
            <SkillsDetailPanel adapter={adapter} snapshot={snapshot} onOpenFile={onOpenFile} />
          </div>
        ) : null}
        <section aria-labelledby={resultsId} className="min-w-0 space-y-2 @min-[46rem]:order-1">
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 border-b border-border pb-2">
            <h2 id={resultsId} ref={resultsHeading} tabIndex={-1} className="font-semibold">
              {gt("Results")}
            </h2>
            {snapshot.window > 0 ? (
              <SkillsAction
                size="xs"
                capability={controls.backToFirstResults}
                onClick={adapter.backToFirstResults}
              >
                {gt("Back to first results")}
              </SkillsAction>
            ) : null}
          </div>
          {detail?.kind !== "pins" ? (
            <SkillsConfiguredPins adapter={adapter} snapshot={snapshot} />
          ) : null}
          <SkillsRows adapter={adapter} snapshot={snapshot} />
          <SkillsUnlistedPlacements adapter={adapter} snapshot={snapshot} />
        </section>
      </div>
    </section>
  );
}

function SkillsConnectLaunchBanner({ adapter, snapshot }: SkillsViewProps) {
  const gt = useGT();
  const reason = useSkillsReason();
  const spaceLabel = useSkillSpaceLabel();
  const { connectToolsLaunch: launch, teamDirectoryRetry, controls } = snapshot;
  if (!launch) return null;
  const space = spaceLabel(launch.spaceLabel);
  let message: string;
  switch (launch.reason) {
    case "signed-out":
      message = gt("Sign in to Connect to open {space}.", { space });
      break;
    case "checking":
      message = `${space} · ${gt("Loading Connect spaces…")}`;
      break;
    case "unavailable":
      message = `${space} · ${gt("Could not load Connect spaces.")}`;
      break;
    default:
      message = `${space} · ${reason(launch.reason)}`;
  }
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <p
        role={launch.kind === "pending" ? "status" : "alert"}
        aria-label={gt("Package tools")}
        className="text-sm wrap-anywhere text-muted-foreground"
      >
        {message}
      </p>
      {launch.reason === "unavailable" && teamDirectoryRetry ? (
        <SkillsAction size="xs" capability={teamDirectoryRetry} onClick={adapter.retryTeams}>
          {gt("Retry teams")}
        </SkillsAction>
      ) : null}
      <SkillsAction
        capability={controls.closePackageTools}
        size="xs"
        variant="ghost"
        onClick={adapter.closePackageTools}
      >
        {gt("Dismiss")}
      </SkillsAction>
    </div>
  );
}

function SkillsProjectChoices({ adapter, snapshot }: SkillsViewProps) {
  const gt = useGT();
  const { returnToGroup } = snapshot.controls;
  return returnToGroup.reason !== "not-applicable" ? (
    <SkillsAction capability={returnToGroup} onClick={adapter.returnToGroup}>
      {gt("Choose another checkout")}
    </SkillsAction>
  ) : snapshot.projectChoices.length > 0 ? (
    <fieldset className="min-w-0 space-y-2">
      <legend className="text-sm font-medium">{gt("Choose project checkout")}</legend>
      <div className="flex flex-wrap items-start gap-2">
        {snapshot.projectChoices.map(({ project, select }) => (
          <SkillsAction
            key={project.projectId}
            capability={select}
            onClick={() => adapter.selectProject(project.projectId)}
          >
            {project.workspaceRoot}
          </SkillsAction>
        ))}
      </div>
    </fieldset>
  ) : null;
}
