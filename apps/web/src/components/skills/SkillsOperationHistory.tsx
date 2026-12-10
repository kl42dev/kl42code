import type { SkillsOperationHistoryView } from "@t3tools/client-runtime/state/skillsManager";
import { useGT, useMessages } from "gt-react";

import { formatRelativeTimeLabel } from "../../timestampFormat";
import {
  operationReasonLabels,
  operationStatusLabels,
  SkillsAction,
  useSkillsOperationAction,
  useSkillsReason,
} from "./SkillsFeedback";
import { SkillsOperationRecordActions, useSkillsOperationTitle } from "./SkillsOperation";
import type { SkillsViewProps } from "./useSkillsManager";

export function SkillsOperationHistory({
  adapter,
  snapshot,
  view,
}: SkillsViewProps & {
  readonly view: SkillsOperationHistoryView;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const reason = useSkillsReason();
  const title = useSkillsOperationTitle();
  const run = useSkillsOperationAction(adapter);
  return (
    <div className="space-y-3 text-sm wrap-anywhere">
      {view.status === "loading" ? <p role="status">{gt("Loading operations…")}</p> : null}
      {view.status === "error" ? (
        <div className="space-y-2">
          <p role="alert">{view.error ? reason(view.error) : gt("Could not load operations.")}</p>
          <SkillsAction
            capability={snapshot.controls.openOperationHistory}
            onClick={() => run(adapter.openOperationHistory)}
          >
            {gt("Retry")}
          </SkillsAction>
        </div>
      ) : null}
      {view.items.length ? (
        <ul className="max-h-96 space-y-2 overflow-y-auto overscroll-y-contain">
          {view.items.map((item) => {
            const isoDate = new Date(item.finishedAt ?? item.createdAt).toISOString();
            return (
              <li key={item.opId} className="space-y-2 rounded-lg border border-border p-2">
                <h3 className="font-medium">{title(item.title)}</h3>
                <p className="text-muted-foreground">
                  {resolve(operationStatusLabels[item.status])} ·{" "}
                  <time dateTime={isoDate}>
                    {formatRelativeTimeLabel(isoDate, undefined, resolve)}
                  </time>
                </p>
                {item.targetReason ? (
                  <p>{resolve(operationReasonLabels[item.targetReason])}</p>
                ) : null}
                <SkillsOperationRecordActions adapter={adapter} item={item} />
              </li>
            );
          })}
        </ul>
      ) : view.status === "ready" ? (
        <p>{gt("No operations yet.")}</p>
      ) : null}
      {view.more ? (
        <SkillsAction capability={view.more} onClick={() => run(adapter.loadMoreOperationHistory)}>
          {gt("Load more")}
        </SkillsAction>
      ) : null}
    </div>
  );
}
