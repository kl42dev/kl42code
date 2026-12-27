import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react";
import { useRef, useState } from "react";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { createProjectSetupCommands } from "@t3tools/client-runtime/state/projectSetup";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { connectionAtomRuntime } from "../../connection/runtime";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import {
  Dialog,
  DialogPopup,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogPanel,
  DialogFooter,
} from "../ui/dialog";

const commands = createProjectSetupCommands(connectionAtomRuntime);

export function ProjectSetupDialog({
  environmentId,
  projectId,
  onClose,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  onClose: () => void;
}) {
  const gt = useGT();
  const canInspect = useAtomValue(commands.inspect.permissionAtom(environmentId));
  const canPreview = useAtomValue(commands.preview.permissionAtom(environmentId));
  const canAdvise = useAtomValue(commands.advise.permissionAtom(environmentId));
  const busyRef = useRef(false);
  const canSave = useAtomValue(commands.apply.permissionAtom(environmentId));
  const advise = useAtomCommand(commands.advise, { reportFailure: false });
  const inspect = useAtomCommand(commands.inspect, { reportFailure: false });
  const preview = useAtomCommand(commands.preview, { reportFailure: false });
  const apply = useAtomCommand(commands.apply, { reportFailure: false });
  type Inventory = Extract<Awaited<ReturnType<typeof inspect>>, { _tag: "Success" }>["value"];
  type Preview = Extract<Awaited<ReturnType<typeof preview>>, { _tag: "Success" }>["value"];
  type Advice = Extract<Awaited<ReturnType<typeof advise>>, { _tag: "Success" }>["value"];
  const [advice, setAdvice] = useState<Advice | null>(null);
  const [generator, setGenerator] = useState("");
  const [model, setModel] = useState("");
  const [inventory, setInventory] = useState<Inventory | null>(null);
  const [review, setReview] = useState<Preview | null>(null);
  const [command, setCommand] = useState("");
  const [envPaths, setEnvPaths] = useState<string[]>([]);
  const [localWorktrees, setLocalWorktrees] = useState(false);
  const [activate, setActivate] = useState(false);
  const [replace, setReplace] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const existingSetup = inventory?.actionsBefore.find((action) => action.runOnWorktreeCreate);

  const run = async (task: () => Promise<void>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      await task();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
    busyRef.current = false;
    setBusy(false);
  };
  const load = () =>
    run(async () => {
      const result = await inspect({ environmentId, input: { projectId } });
      if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      setSaved(null);
      setAdvice(null);
      setActivate(false);
      setReplace(false);
      setInventory(result.value);
      setCommand(result.value.suggestedCommand ?? "");
      setEnvPaths([]);
      setReview(null);
    });
  const askAi = () =>
    run(async () => {
      const selected = inventory?.aiGenerators.find((entry) => entry.id === generator);
      if (!inventory || !selected) return;
      const result = await advise({
        environmentId,
        input: {
          projectId,
          inventoryRevision: inventory.inventoryRevision,
          generatorId: selected.id,
          model,
        },
      });
      if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      setAdvice(result.value);
    });
  const buildPreview = () =>
    run(async () => {
      if (!inventory) return;
      const result = await preview({
        environmentId,
        input: {
          projectId,
          inventoryRevision: inventory.inventoryRevision,
          command,
          ...(localWorktrees ? { worktreesDirectory: ".wt" } : {}),
          envFiles: envPaths.map((path) => ({ path, required: true })),
          activation: activate ? "activateForProject" : "repositoryOnly",
          ...(replace && existingSetup ? { replaceSetupActionId: existingSetup.id } : {}),
        },
      });
      if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      setReview(result.value);
    });
  const save = () =>
    run(async () => {
      if (!review) return;
      const result = await apply({
        environmentId,
        input: { projectId, previewRevision: review.previewRevision },
      });
      if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      const count = result.value.filesSaved.length;
      setSaved(
        [
          result.value.actionActivated
            ? gt("{count} files saved. Setup action activated for this project.", { count })
            : gt("{count} files saved. Setup action has not been activated.", { count }),
          ...result.value.warnings,
        ].join(" "),
      );
      setReview(null);
    });

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{gt("Suggest setup")}</DialogTitle>
          <DialogDescription>
            {gt(
              "Prepare a setup action for this project's environment. Saving does not run the command.",
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-4">
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
            {saved ? (
              <p role="status">{saved}</p>
            ) : review ? (
              <>
                <p className="text-sm">
                  {review.activation === "activateForProject"
                    ? gt(
                        "Review every file before saving. The project action will also be activated on this environment.",
                      )
                    : gt("Review every file before saving. Only repository files will be saved.")}
                </p>
                {review.warnings.map((warning) => (
                  <p key={warning} className="text-sm">
                    {warning}
                  </p>
                ))}
                {review.files.map((file) => (
                  <section key={file.path}>
                    <h3 className="font-mono text-sm font-semibold">{file.path}</h3>
                    <details>
                      <summary>
                        {gt("Before", { $context: "file contents before the change" })}
                      </summary>
                      <pre className="overflow-auto whitespace-pre-wrap text-xs">
                        {file.before ?? gt("New file")}
                      </pre>
                    </details>
                    <pre className="max-h-72 overflow-auto whitespace-pre-wrap rounded border p-3 text-xs">
                      {file.diff}
                    </pre>
                  </section>
                ))}
                <details>
                  <summary>{gt("Active actions before and after")}</summary>
                  <pre className="overflow-auto whitespace-pre-wrap text-xs">
                    {JSON.stringify(
                      { before: review.actionsBefore, after: review.actionsAfter },
                      null,
                      2,
                    )}
                  </pre>
                </details>
              </>
            ) : inventory ? (
              <>
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={localWorktrees}
                    disabled={busy}
                    onChange={(event) => setLocalWorktrees(event.target.checked)}
                  />
                  {gt("Create worktrees in .wt inside this project (adds .wt to .gitignore)")}
                </label>
                <p className="break-all text-sm">{inventory.root}</p>
                {inventory.warnings.map((warning) => (
                  <p key={warning} className="text-sm">
                    {warning}
                  </p>
                ))}
                <details>
                  <summary>{gt("Project evidence and AI proposal")}</summary>
                  <p className="text-sm">
                    {gt(
                      "The summaries and filenames below are sent to the selected provider. This uses your provider allowance or API billing. No tools or environment file contents are included.",
                    )}
                  </p>
                  <pre className="overflow-auto whitespace-pre-wrap text-xs">
                    {JSON.stringify(
                      {
                        manifests: inventory.manifests,
                        lockfiles: inventory.lockfiles,
                        envCandidates: inventory.envCandidates,
                      },
                      null,
                      2,
                    )}
                  </pre>
                  {inventory.aiGenerators.length ? (
                    <div className="flex flex-col gap-2">
                      <p className="text-sm">
                        {gt("Only providers that support proposals without tools are listed.")}
                      </p>
                      <label className="text-sm">
                        {gt("Provider")}
                        <select
                          value={generator}
                          disabled={busy}
                          onChange={(event) => setGenerator(event.target.value)}
                        >
                          <option value="">{gt("Choose a provider")}</option>
                          {inventory.aiGenerators.map((entry) => (
                            <option key={entry.id} value={entry.id}>
                              {entry.name}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="text-sm">
                        {gt("Model")}
                        <Input
                          value={model}
                          disabled={busy}
                          onChange={(event) => setModel(event.target.value)}
                          placeholder={gt("Model ID")}
                        />
                      </label>
                      <Button
                        variant="outline"
                        disabled={busy || !canAdvise || !generator || !model.trim()}
                        onClick={() => void askAi()}
                      >
                        {gt("Request AI proposal")}
                      </Button>
                    </div>
                  ) : (
                    <p className="text-sm">
                      {gt(
                        "Enable a supported provider or text generator in Settings to use AI advice. You can continue with the install command below.",
                      )}
                    </p>
                  )}
                  {advice && (
                    <div className="flex flex-col gap-2 text-sm">
                      {advice.steps.map((step) => (
                        <div key={step.id}>
                          <p>{step.purpose}</p>
                          <pre className="whitespace-pre-wrap">
                            {step.cwd}: {step.command}
                          </pre>
                          {step.cwd === "." && (
                            <Button
                              size="xs"
                              variant="outline"
                              disabled={busy}
                              onClick={() => setCommand(step.command)}
                            >
                              {gt("Use this command")}
                            </Button>
                          )}
                        </div>
                      ))}
                      {advice.questions.map((question) => (
                        <p key={question.id}>{question.text}</p>
                      ))}
                      {[...advice.integrationNotes, ...advice.warnings].map((note) => (
                        <p key={note}>{note}</p>
                      ))}
                    </div>
                  )}
                </details>
                <label className="flex flex-col gap-2 text-sm">
                  {gt("Install command")}
                  <Textarea
                    value={command}
                    onChange={(event) => setCommand(event.target.value)}
                    disabled={busy}
                  />
                </label>
                <fieldset className="flex flex-col gap-2 text-sm">
                  <legend>{gt("Environment links")}</legend>
                  <p>
                    {gt(
                      "Selected files are shared with the original checkout. Editing a link changes the original file. Contents are never read for this proposal.",
                    )}
                  </p>
                  {inventory.envCandidates.map(({ path }) => (
                    <label key={path} className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        disabled={busy}
                        checked={envPaths.includes(path)}
                        onChange={(event) =>
                          setEnvPaths(
                            event.target.checked
                              ? [...envPaths, path]
                              : envPaths.filter((entry) => entry !== path),
                          )
                        }
                      />
                      {path}
                    </label>
                  ))}
                  {inventory.envCandidates.length === 0 && (
                    <p>{gt("No environment files found.")}</p>
                  )}
                </fieldset>
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={activate}
                    disabled={busy}
                    onChange={(event) => setActivate(event.target.checked)}
                  />
                  {gt("Activate for this project on this environment")}
                </label>
                {existingSetup && (
                  <label className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={replace}
                      disabled={busy}
                      onChange={(event) => setReplace(event.target.checked)}
                    />
                    {gt("Replace the setup role of “{name}”", { name: existingSetup.name })}
                  </label>
                )}
              </>
            ) : (
              <p className="text-sm">
                {gt(
                  "Inspect package manifests, lockfile names and environment file paths to prepare a proposal.",
                )}
              </p>
            )}
          </div>
        </DialogPanel>
        <DialogFooter>
          {inventory && (
            <Button variant="outline" disabled={busy || !canInspect} onClick={() => void load()}>
              {gt("Inspect again")}
            </Button>
          )}
          <Button variant="outline" disabled={busy} onClick={onClose}>
            {saved ? gt("Close") : gt("Cancel")}
          </Button>
          {!saved &&
            (review ? (
              <>
                <Button variant="outline" disabled={busy} onClick={() => setReview(null)}>
                  {gt("Back")}
                </Button>
                <Button disabled={busy || !canSave} onClick={() => void save()}>
                  {gt("Save reviewed changes")}
                </Button>
              </>
            ) : inventory ? (
              <Button
                disabled={busy || !canPreview || !command.trim()}
                onClick={() => void buildPreview()}
              >
                {gt("Review changes")}
              </Button>
            ) : (
              <Button disabled={busy || !canInspect} onClick={() => void load()}>
                {gt("Inspect project")}
              </Button>
            ))}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
