import { useGT } from "gt-react";
import { lazy, Suspense } from "react";

import { useRightPanelStore } from "../../rightPanelStore";
import { Sheet, SheetPopup, SheetHeader, SheetTitle } from "../ui/sheet";
import type { SkillsTarget } from "../skills/useSkillsManager";

const LazySkillsManager = lazy(() =>
  import("../skills/SkillsManager").then(({ SkillsManager }) => ({ default: SkillsManager })),
);

export function ActivePromptsManagerDialog({
  onOpenChange,
  target,
}: {
  readonly target: SkillsTarget;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const gt = useGT();
  const { environmentId, savedThreadId } = target.context;
  return (
    <Sheet open onOpenChange={onOpenChange}>
      <SheetPopup className="w-full max-w-4xl">
        <SheetHeader>
          <SheetTitle>{gt("Skills")}</SheetTitle>
        </SheetHeader>
        <div className="min-h-0 flex-1 overflow-y-auto p-4 pt-0">
          <Suspense fallback={<p role="status">{gt("Loading…")}</p>}>
            <LazySkillsManager
              {...target}
              onOpenFile={
                savedThreadId
                  ? (path) => {
                      useRightPanelStore
                        .getState()
                        .openFile({ environmentId, threadId: savedThreadId }, path);
                      onOpenChange(false);
                    }
                  : undefined
              }
            />
          </Suspense>
        </div>
      </SheetPopup>
    </Sheet>
  );
}
