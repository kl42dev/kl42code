import { AuthOrchestrationOperateScope, type EnvironmentId } from "@t3tools/contracts";
import { useState } from "react";

import { useProjectScans } from "../../onboarding/useProjectScans";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentsWithScope } from "../../state/session";
import { Checkbox } from "../ui/checkbox";
import { Dialog } from "../ui/dialog";
import { toastManager } from "../ui/toast";
import { WizardHeader, WizardPanel, WizardPopup } from "../ui/wizard";
import { ImportStep, type ImportSelection } from "./SessionImportStep";

export default function SessionImportDialog({ onClose }: { readonly onClose: () => void }) {
  const { environments } = useEnvironments();
  const connected = environments.filter(
    (environment) => environment.connection.phase === "connected",
  );
  const writable = useEnvironmentsWithScope(connected, AuthOrchestrationOperateScope);
  const [selection, setSelection] = useState<ReadonlySet<EnvironmentId> | null>(null);
  const selectedIds = connected
    .filter(
      (environment) =>
        writable.has(environment.environmentId) &&
        (selection?.has(environment.environmentId) ?? true),
    )
    .map((environment) => environment.environmentId);
  const scans = useProjectScans(selectedIds, { refreshOnMount: true });
  const [importSelection, setImportSelection] = useState<ImportSelection | null>(null);
  const [isImporting, setIsImporting] = useState(false);

  return (
    <Dialog
      open
      onOpenChange={(open, event) => {
        if (isImporting) event.cancel();
        else if (!open) onClose();
      }}
    >
      <WizardPopup size="wide" bottomStickOnMobile={false}>
        <WizardHeader title="Import existing sessions" />
        <WizardPanel>
          {connected.length > 0 ? (
            <fieldset className="mb-5 space-y-2" disabled={isImporting}>
              <legend className="mb-2 text-sm font-medium">Computers to import from</legend>
              {connected.map((environment) => (
                <label key={environment.environmentId} className="flex items-center gap-2 text-sm">
                  <Checkbox
                    checked={selectedIds.includes(environment.environmentId)}
                    disabled={!writable.has(environment.environmentId)}
                    onCheckedChange={(checked) => {
                      const next = new Set(selectedIds);
                      if (checked) next.add(environment.environmentId);
                      else next.delete(environment.environmentId);
                      setSelection(next);
                    }}
                  />
                  {environment.label}
                  {!writable.has(environment.environmentId) ? " (read only)" : null}
                </label>
              ))}
            </fieldset>
          ) : (
            <p className="mb-5 text-sm text-muted-foreground">
              Connect a computer in Settings → Connections to import its sessions.
            </p>
          )}
          <ImportStep
            scans={scans}
            importSelection={importSelection}
            onImportSelectionChange={setImportSelection}
            isImporting={isImporting}
            setIsImporting={setIsImporting}
            cancelLabel="Cancel"
            onDone={async (_projectRef, warning, count = 0) => {
              onClose();
              if (warning) {
                toastManager.add({
                  type: "warning",
                  title: "Some history was not imported",
                  description: warning,
                  timeout: 0,
                });
              } else if (count > 0) {
                toastManager.add({
                  type: "success",
                  title: `Imported ${count} ${count === 1 ? "thread" : "threads"}`,
                });
              }
              return true;
            }}
          />
        </WizardPanel>
      </WizardPopup>
    </Dialog>
  );
}
