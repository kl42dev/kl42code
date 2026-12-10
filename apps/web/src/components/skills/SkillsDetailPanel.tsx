import type {
  SkillsDetail,
  SkillsDetailOperation,
  SkillsFileOpenTarget,
} from "@t3tools/client-runtime/state/skillsManager";
import {
  describeThreadInstruction,
  describeThreadInstructionsSource,
  formatThreadInstructionSize,
  keyedThreadInstructions,
  summarizeThreadInstructions,
} from "@t3tools/client-runtime/thread-instructions";
import { msg, useGT, useLocale, useMessages } from "gt-react";
import { useId } from "react";

import { formatProviderDriverKindLabel } from "../../providerModels";
import { SkillsCheckoutDetail } from "./SkillsCheckoutDetail";
import {
  SkillsConnectDetail,
  SkillsConnectPackages,
  SkillsRelayReview,
} from "./SkillsConnectDetails";
import { SkillsAction, useSkillsFeedback, useSkillsReason } from "./SkillsFeedback";
import { SkillsInventoryDetail } from "./SkillsFiles";
import { SkillsLocalDetail, SkillsLocalPackageTools } from "./SkillsLibraryDetails";
import { SkillsPins } from "./SkillsPins";
import { operationHistoryLabel, SkillsOperation, SkillsOperationOffers } from "./SkillsOperation";
import { SkillsOperationHistory } from "./SkillsOperationHistory";
import { Button } from "../ui/button";
import type { SkillsDetailProps, SkillsViewProps } from "./useSkillsManager";

function revealDetail(panel: HTMLElement | null) {
  panel?.focus({ preventScroll: true });
  panel?.scrollIntoView({ block: "nearest" });
}

function detailKey(detail: SkillsDetail) {
  switch (detail.kind) {
    case "inventory":
      return JSON.stringify(["inventory", detail.copyIdentity.copyId]);
    case "error":
      return JSON.stringify(["error", detail.operation]);
    case "connect":
      return JSON.stringify([detail.row.id, detail.action?.source.scope]);
    case "pins":
      return JSON.stringify(["pins", detail.scope, detail.driver]);
    case "local":
      return JSON.stringify(["local", detail.ref]);
    case "checkout":
      return JSON.stringify(["checkout", detail.registered, detail.path]);
    case "package":
      return JSON.stringify(["package", detail.target]);
    case "pull":
    case "publish":
      return JSON.stringify([detail.kind, detail.review.reviewId]);
    default:
      return detail.kind;
  }
}

interface DetailProps extends SkillsViewProps {
  readonly onOpenFile?: ((target: SkillsFileOpenTarget) => void) | undefined;
}

export function SkillsDetailPanel({ adapter, snapshot, onOpenFile }: DetailProps) {
  const gt = useGT();
  const reason = useSkillsReason();
  const titleId = useId();
  const resolve = useMessages();
  const { controls, detail, detailStatus, operation, operationHistory } = snapshot;
  if (!operation && !operationHistory && !detail) return null;
  const tools = detail?.kind === "package";
  const pane = operation ? "operation" : operationHistory ? "history" : detail && detailKey(detail);
  return (
    <section
      key={pane}
      ref={revealDetail}
      tabIndex={-1}
      aria-labelledby={titleId}
      className="min-w-0 space-y-3 rounded-xl border border-border p-3"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <h2 id={titleId} className="font-semibold">
          {operation
            ? gt("Skill operation")
            : operationHistory
              ? resolve(operationHistoryLabel)
              : tools
                ? gt("Package tools")
                : gt("Skill details")}
        </h2>
        {operation?.state === "ready" ? null : operation || operationHistory ? (
          <Button
            size="xs"
            variant="ghost"
            onClick={operation ? adapter.closeOperation : adapter.closeOperationHistory}
          >
            {operation ? gt("Close operation") : gt("Close History")}
          </Button>
        ) : (
          <SkillsAction
            capability={tools ? controls.closePackageTools : controls.closeDetail}
            size="xs"
            variant="ghost"
            onClick={tools ? adapter.closePackageTools : adapter.closeDetail}
          >
            {tools ? gt("Close Package tools") : gt("Close details")}
          </SkillsAction>
        )}
      </div>
      {operation ? (
        <SkillsOperation adapter={adapter} view={operation} />
      ) : operationHistory ? (
        <SkillsOperationHistory adapter={adapter} snapshot={snapshot} view={operationHistory} />
      ) : detail ? (
        <>
          {detailStatus ? (
            <p role="status" className="text-sm text-muted-foreground">
              {reason(detailStatus)}
            </p>
          ) : null}
          {(detail.kind === "inventory" || detail.kind === "local") && detail.operations?.length ? (
            <SkillsOperationOffers offers={detail.operations} adapter={adapter} />
          ) : null}
          <Detail detail={detail} adapter={adapter} snapshot={snapshot} onOpenFile={onOpenFile} />
        </>
      ) : null}
    </section>
  );
}

const operationLabels = {
  row: null,
  "created-copy": msg("Open file"),
  pins: msg("Harness pins"),
  instructions: msg("T3 instructions"),
  checkout: msg("Inspect checkout pin"),
  pull: msg("Review pull"),
  publish: msg("Review publish"),
} satisfies Record<SkillsDetailOperation["kind"], string | null>;

function Detail({
  detail,
  adapter,
  snapshot,
  onOpenFile,
}: DetailProps & { readonly detail: SkillsDetail }) {
  const gt = useGT();
  switch (detail.kind) {
    case "loading":
      return <p role="status">{gt("Loading skill details…")}</p>;
    case "error":
      return <SkillsDetailError detail={detail} adapter={adapter} snapshot={snapshot} />;
    case "inventory":
      return (
        <SkillsInventoryDetail
          detail={detail}
          adapter={adapter}
          snapshot={snapshot}
          onOpenFile={onOpenFile}
        />
      );
    case "pins":
      return <SkillsPins detail={detail} adapter={adapter} snapshot={snapshot} />;
    case "connect":
      return <SkillsConnectDetail detail={detail} adapter={adapter} />;
    case "instructions":
      return <SkillsInstructionsDetail detail={detail} adapter={adapter} snapshot={snapshot} />;
    case "local":
      return <SkillsLocalDetail detail={detail} adapter={adapter} snapshot={snapshot} />;
    case "checkout":
      return <SkillsCheckoutDetail detail={detail} adapter={adapter} />;
    case "package": {
      const { target } = detail;
      return target.kind === "local" ? (
        <SkillsLocalPackageTools
          target={target}
          detail={detail}
          adapter={adapter}
          snapshot={snapshot}
        />
      ) : (
        <SkillsConnectPackages
          target={target}
          detail={detail}
          adapter={adapter}
          snapshot={snapshot}
        />
      );
    }
    case "pull":
    case "publish":
      return <SkillsRelayReview detail={detail} adapter={adapter} snapshot={snapshot} />;
  }
}

function SkillsDetailError({ detail, adapter, snapshot }: SkillsDetailProps<"error">) {
  const gt = useGT();
  const resolve = useMessages();
  const reason = useSkillsReason();
  const feedback = useSkillsFeedback();
  const operation = operationLabels[detail.operation.kind];
  return (
    <>
      {operation ? <h3 className="font-medium">{resolve(operation)}</h3> : null}
      <p role="alert" className="text-sm wrap-anywhere text-destructive">
        {reason(detail.reason)}
      </p>
      <SkillsAction
        capability={snapshot.controls.retryDetail}
        size="xs"
        onClick={() => void adapter.retryDetail().then(feedback)}
      >
        {gt("Retry")}
      </SkillsAction>
    </>
  );
}

function SkillsInstructionsDetail({
  detail,
  adapter,
  snapshot,
}: SkillsDetailProps<"instructions">) {
  const gt = useGT();
  const resolve = useMessages();
  const locale = useLocale();
  const { driver, source, sections } = detail.value;
  const total = summarizeThreadInstructions(sections);
  const feedback = useSkillsFeedback();
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-medium">{gt("T3 instructions")}</h3>
        <SkillsAction
          size="xs"
          capability={snapshot.controls.openInstructions}
          onClick={() => void adapter.openInstructions().then(feedback)}
        >
          {gt("Refresh")}
        </SkillsAction>
      </div>
      <p className="text-sm wrap-anywhere text-muted-foreground">
        {formatProviderDriverKindLabel(driver)} ·{" "}
        {describeThreadInstructionsSource(source, resolve) ?? source}
      </p>
      <p className="text-xs text-muted-foreground">
        {gt("{count, plural, one {{count} section} other {{count} sections}} · {size}", {
          count: total.count,
          size: formatThreadInstructionSize(total.utf8Bytes, locale, resolve),
        })}
      </p>
      {total.count === 0 ? <p>{gt("No instructions were reported.")}</p> : null}
      {keyedThreadInstructions(sections).map(({ key, section }) => {
        const { name, channel, reasons, size } = describeThreadInstruction(
          section,
          resolve,
          locale,
        );
        return (
          <details key={key} className="space-y-2 text-sm wrap-anywhere">
            <summary className="cursor-pointer font-medium">{name}</summary>
            <p className="text-xs text-muted-foreground">{gt("Read-only · {size}", { size })}</p>
            <p className="text-muted-foreground">{[channel, ...reasons].join(" · ")}</p>
            <pre className="max-h-80 overflow-y-auto wrap-anywhere whitespace-pre-wrap">
              {section.text}
            </pre>
          </details>
        );
      })}
    </>
  );
}
