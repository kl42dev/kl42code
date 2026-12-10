import type { ThreadId } from "@t3tools/contracts";
import { workspaceRelativeFilePath } from "@t3tools/shared/path";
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
  rightPanelThreadId,
  workspaceRoot,
  target,
}: {
  readonly target: SkillsTarget;
  readonly rightPanelThreadId: ThreadId;
  readonly workspaceRoot: string | undefined;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const gt = useGT();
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
              onOpenFile={(file) => {
                const ref = {
                  environmentId: file.environmentId,
                  threadId: file.kind === "thread" ? file.threadId : rightPanelThreadId,
                };
                const cwd = file.kind === "draft" ? file.cwd : workspaceRoot;
                useRightPanelStore
                  .getState()
                  .openFile(ref, workspaceRelativeFilePath(file.path, cwd) ?? file.path);
                onOpenChange(false);
              }}
            />
          </Suspense>
        </div>
      </SheetPopup>
    </Sheet>
  );
}
