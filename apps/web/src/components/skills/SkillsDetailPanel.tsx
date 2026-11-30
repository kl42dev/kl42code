import type {
  SkillsDetail,
  SkillsManagerAdapter,
  SkillsManagerSnapshot,
} from "@t3tools/client-runtime/state/skillsManager";
import {
  describeThreadInstruction,
  describeThreadInstructionsSource,
  formatThreadInstructionSize,
  keyedThreadInstructions,
  summarizeThreadInstructions,
} from "@t3tools/client-runtime/thread-instructions";
import { useGT, useLocale, useMessages } from "gt-react";
import { useId } from "react";

import { formatProviderDriverKindLabel } from "../../providerModels";
import { Button } from "../ui/button";
import {
  SkillsConnectDetail,
  SkillsConnectPackages,
  SkillsRelayReview,
} from "./SkillsConnectDetails";
import { isInstructionsError, useSkillsReason } from "./SkillsFeedback";
import { SkillsInventoryDetail } from "./SkillsFiles";
import {
  SkillsCheckoutDetail,
  SkillsLocalDetail,
  SkillsLocalPackageTools,
} from "./SkillsLibraryDetails";
import { SkillsPins } from "./SkillsPins";
import type { SkillsDetailProps, SkillsViewProps } from "./useSkillsManager";

function revealDetail(panel: HTMLElement | null) {
  panel?.focus({ preventScroll: true });
  panel?.scrollIntoView({ block: "nearest" });
}

function detailKey(detail: SkillsDetail | null) {
  switch (detail?.kind) {
    case "inventory":
      return detail.row.id;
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
      return detail?.kind ?? "package";
  }
}

export function SkillsDetailPanel({ adapter, snapshot }: SkillsViewProps) {
  const gt = useGT();
  const titleId = useId();
  const { detail, packageTools } = snapshot;
  if (!detail && !packageTools) return null;
  const tools = packageTools && (detail === null || detail.kind === "package");
  return (
    <section
      key={detailKey(detail)}
      ref={revealDetail}
      tabIndex={-1}
      aria-labelledby={titleId}
      className="min-w-0 space-y-3 rounded-xl border border-border p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id={titleId} className="font-semibold">
          {tools ? gt("Package tools") : gt("Skill details")}
        </h2>
        <Button
          size="xs"
          variant="ghost"
          onClick={tools ? adapter.closePackageTools : adapter.closeDetail}
        >
          {tools ? gt("Close Package tools") : gt("Close details")}
        </Button>
      </div>
      {detail ? (
        <Detail detail={detail} adapter={adapter} snapshot={snapshot} />
      ) : snapshot.tab === "connect" ? (
        <SkillsConnectPackages adapter={adapter} snapshot={snapshot} />
      ) : (
        <SkillsLocalPackageTools adapter={adapter} snapshot={snapshot} />
      )}
    </section>
  );
}

function Detail({
  detail,
  adapter,
  snapshot,
}: {
  readonly detail: SkillsDetail;
  readonly adapter: SkillsManagerAdapter;
  readonly snapshot: SkillsManagerSnapshot;
}) {
  const gt = useGT();
  const reason = useSkillsReason();
  switch (detail.kind) {
    case "loading":
      return <p role="status">{gt("Loading skill details…")}</p>;
    case "error":
      return (
        <>
          <p role="alert" className="text-sm wrap-anywhere text-destructive">
            {reason(detail.reason)}
          </p>
          {isInstructionsError(detail.reason) ? (
            <Button
              size="sm"
              variant="outline"
              disabled={!snapshot.permissions.readThreadInstructions}
              onClick={() => void adapter.openInstructions()}
            >
              {gt("Retry")}
            </Button>
          ) : null}
        </>
      );
    case "inventory":
      return <SkillsInventoryDetail detail={detail} adapter={adapter} snapshot={snapshot} />;
    case "pins":
      return <SkillsPins detail={detail} adapter={adapter} snapshot={snapshot} />;
    case "connect":
      return <SkillsConnectDetail detail={detail} adapter={adapter} snapshot={snapshot} />;
    case "instructions":
      return <SkillsInstructionsDetail detail={detail} adapter={adapter} snapshot={snapshot} />;
    case "local":
      return <SkillsLocalDetail detail={detail} adapter={adapter} snapshot={snapshot} />;
    case "checkout":
      return <SkillsCheckoutDetail detail={detail} adapter={adapter} snapshot={snapshot} />;
    case "package":
      return detail.target.kind === "local" ? (
        <SkillsLocalPackageTools detail={detail} adapter={adapter} snapshot={snapshot} />
      ) : (
        <SkillsConnectPackages detail={detail} adapter={adapter} snapshot={snapshot} />
      );
    case "pull":
    case "publish":
      return <SkillsRelayReview detail={detail} adapter={adapter} snapshot={snapshot} />;
  }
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
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-medium">{gt("T3 instructions")}</h3>
        <Button
          size="xs"
          variant="outline"
          disabled={snapshot.busy || !snapshot.permissions.readThreadInstructions}
          onClick={() => void adapter.openInstructions()}
        >
          {gt("Refresh")}
        </Button>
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
