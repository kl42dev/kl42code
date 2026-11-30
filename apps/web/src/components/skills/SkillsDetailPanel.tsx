import type {
  SkillsDetail,
  SkillsManagerAdapter,
  SkillsManagerSnapshot,
} from "@t3tools/client-runtime/state/skillsManager";
import { useGT } from "gt-react";
import { useId } from "react";

import { Button } from "../ui/button";
import {
  SkillsConnectDetail,
  SkillsConnectPackages,
  SkillsRelayReview,
} from "./SkillsConnectDetails";
import { useSkillsReason } from "./SkillsFeedback";
import { SkillsInventoryDetail } from "./SkillsFiles";
import {
  SkillsCheckoutDetail,
  SkillsLocalDetail,
  SkillsLocalPackageTools,
} from "./SkillsLibraryDetails";
import { SkillsPins } from "./SkillsPins";
import type { SkillsViewProps } from "./useSkillsManager";

function revealDetail(panel: HTMLElement | null) {
  panel?.focus({ preventScroll: true });
  panel?.scrollIntoView({ block: "nearest" });
}

export function SkillsDetailPanel({ adapter, snapshot }: SkillsViewProps) {
  const gt = useGT();
  const titleId = useId();
  const { detail, packageTools } = snapshot;
  if (!detail && !packageTools) return null;
  const tools = packageTools && (detail === null || detail.kind === "package");
  return (
    <section
      key={detail?.kind ?? "package"}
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
        <p role="alert" className="text-sm wrap-anywhere text-destructive">
          {reason(detail.reason)}
        </p>
      );
    case "inventory":
      return (
        <SkillsInventoryDetail
          key={JSON.stringify([detail.row.id, detail.binding?.revision])}
          detail={detail}
          adapter={adapter}
          snapshot={snapshot}
        />
      );
    case "pins":
      return (
        <SkillsPins
          key={JSON.stringify([detail.scope, detail.driver])}
          detail={detail}
          adapter={adapter}
          snapshot={snapshot}
        />
      );
    case "connect":
      return <SkillsConnectDetail detail={detail} adapter={adapter} snapshot={snapshot} />;
    case "instructions":
      return (
        <>
          <h3 className="font-medium">{gt("T3 instructions")}</h3>
          <p className="text-sm wrap-anywhere text-muted-foreground">
            {detail.value.driver} · {detail.value.source}
          </p>
          {detail.value.sections.length === 0 ? (
            <p>{gt("No instructions were reported.")}</p>
          ) : null}
          {detail.value.sections.map((section, index) => (
            <details
              key={JSON.stringify([section.id, index])}
              className="space-y-2 text-sm wrap-anywhere"
            >
              <summary className="cursor-pointer font-medium">{section.id}</summary>
              <p className="text-muted-foreground">
                {section.channel} · {section.conditions.join(", ")}
              </p>
              <pre className="max-h-80 overflow-y-auto wrap-anywhere whitespace-pre-wrap">
                {section.text}
              </pre>
            </details>
          ))}
        </>
      );
    case "local":
      return <SkillsLocalDetail detail={detail} adapter={adapter} snapshot={snapshot} />;
    case "checkout":
      return <SkillsCheckoutDetail detail={detail} adapter={adapter} snapshot={snapshot} />;
    case "package":
      return detail.target.kind === "local" ? (
        <SkillsLocalPackageTools detail={detail} adapter={adapter} snapshot={snapshot} />
      ) : (
        <SkillsConnectPackages
          key={JSON.stringify(detail.target)}
          detail={detail}
          adapter={adapter}
          snapshot={snapshot}
        />
      );
    case "pull":
    case "publish":
      return <SkillsRelayReview detail={detail} adapter={adapter} snapshot={snapshot} />;
  }
}
