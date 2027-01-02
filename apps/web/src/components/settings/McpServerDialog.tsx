import {
  dropsSavedSecrets,
  isInsecureMcpUrl,
  keepsSavedValue,
  mcpServerDraftProblem,
  mcpServerDraftTransport,
  withNewVariable,
  type McpServerDraft,
  type McpServerDraftProblem,
  type McpVariableDraft,
} from "@t3tools/client-runtime/mcp-server-form";
import type { McpServerTransport } from "@t3tools/contracts";
import { isPlainTextMcpCredential } from "@t3tools/shared/agentTools";
import { msg, T, useGT, useMessages } from "gt-react";
import { PlusIcon, XIcon } from "lucide-react";
import { useId, useState, type ReactNode } from "react";

import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";

const INSECURE_URL = msg(
  "Plain HTTP would send this server's headers and data unencrypted, so T3 Code refuses it, private addresses included. Use https, or an address on this machine such as http://localhost.",
);

function draftProblemCopy(problem: McpServerDraftProblem): string {
  switch (problem.field) {
    case "name":
      return problem.reason === "taken"
        ? msg("Another server already has this name.")
        : msg(
            "Use up to 48 lowercase letters, digits, hyphens or underscores, starting with a letter. T3 Code's own names are reserved.",
          );
    case "command":
      return msg("Enter the command that starts the server.");
    case "url":
      switch (problem.reason) {
        case "url-credentials":
          return msg("Move the user name or password out of the URL and into a header.");
        case "url-insecure":
          return INSECURE_URL;
        case "missing":
        case "url-invalid":
          return msg("Enter a full http or https URL.");
      }
    case "variable":
      switch (problem.reason) {
        case "name":
          return msg("Enter a name without spaces, colons or equals signs.");
        case "duplicate":
          return msg("This name is used twice.");
        case "value":
          return msg("Enter a value, or turn Secret off to save it empty.");
      }
  }
}

/** Mounted per open, so each open starts from a fresh draft. */
export function McpServerDialog({
  initialDraft,
  editing,
  projectScoped,
  takenNames,
  removed,
  startupLocked,
  onSave,
  onClose,
}: {
  readonly initialDraft: McpServerDraft;
  readonly editing: boolean;
  readonly projectScoped: boolean;
  readonly takenNames: ReadonlySet<string>;
  /** Deleted by another client while this was open. Saving would add it back. */
  readonly removed: boolean;
  readonly startupLocked: boolean;
  /** Resolves to what went wrong, or null once saved. */
  readonly onSave: (
    name: string,
    server: { readonly transport: McpServerTransport; readonly eager: boolean },
  ) => Promise<string | null>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const formId = useId();
  const [draft, setDraft] = useState(initialDraft);
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const problem = attempted ? mcpServerDraftProblem(draft, takenNames) : undefined;
  const http = draft.kind === "http";
  const insecure = isInsecureMcpUrl(draft);

  const update = (patch: Partial<McpServerDraft>) =>
    setDraft((current) => ({ ...current, ...patch }));
  const updateVariable = (id: number, patch: Partial<McpVariableDraft>) =>
    setDraft((current) => ({
      ...current,
      variables: current.variables.map((variable) =>
        variable.id === id ? { ...variable, ...patch } : variable,
      ),
    }));

  const submit = async () => {
    setAttempted(true);
    if (saving || removed || mcpServerDraftProblem(draft, takenNames) !== undefined) return;
    setSaving(true);
    setFailure(null);
    const message = await onSave(draft.name.trim(), {
      transport: mcpServerDraftTransport(draft),
      eager: draft.eager,
    });
    setSaving(false);
    if (message === null) onClose();
    else setFailure(message);
  };

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>
            {editing ? gt("Edit {server}", { server: draft.name }) : gt("Add an MCP server")}
          </DialogTitle>
          <DialogDescription>
            {projectScoped ? (
              <T>
                New sessions in this project get it. It replaces the environment's server of the
                same name here.
              </T>
            ) : (
              <T>Every agent on this environment gets it in new sessions.</T>
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id={formId}
            className="grid gap-4"
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            <Field label={<T>Name</T>} problem={problem?.field === "name" ? problem : undefined}>
              <Input
                value={draft.name}
                disabled={editing}
                autoComplete="off"
                spellCheck={false}
                aria-invalid={problem?.field === "name"}
                onChange={(event) => update({ name: event.target.value })}
              />
            </Field>
            {editing ? null : (
              <ToggleGroup
                aria-label={gt("How T3 Code reaches it")}
                value={[draft.kind]}
                onValueChange={(values) => {
                  const kind = values[0];
                  if (kind === "stdio" || kind === "http") update({ kind });
                }}
              >
                <ToggleGroupItem value="stdio">
                  <T>Command</T>
                </ToggleGroupItem>
                <ToggleGroupItem value="http">
                  <T>URL</T>
                </ToggleGroupItem>
              </ToggleGroup>
            )}
            {http ? (
              <Field
                label={<T>URL</T>}
                problem={problem?.field === "url" && !insecure ? problem : undefined}
              >
                <Input
                  dir="ltr"
                  value={draft.url}
                  inputMode="url"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="https://"
                  aria-invalid={insecure || problem?.field === "url"}
                  onChange={(event) => update({ url: event.target.value })}
                />
                {insecure ? <ErrorText>{m(INSECURE_URL)}</ErrorText> : null}
              </Field>
            ) : (
              <>
                <Field
                  label={<T>Command</T>}
                  problem={problem?.field === "command" ? problem : undefined}
                >
                  <Input
                    dir="ltr"
                    value={draft.command}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder="npx"
                    aria-invalid={problem?.field === "command"}
                    onChange={(event) => update({ command: event.target.value })}
                  />
                </Field>
                <Field label={<T>Arguments, one per line</T>}>
                  <Textarea
                    dir="ltr"
                    rows={3}
                    value={draft.args}
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(event) => update({ args: event.target.value })}
                  />
                </Field>
              </>
            )}
            <div className="grid gap-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Label render={<span />}>
                  {http ? <T>Headers</T> : <T>Environment variables</T>}
                </Label>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => setDraft(withNewVariable)}
                >
                  <PlusIcon aria-hidden />
                  {http ? <T>Add header</T> : <T>Add variable</T>}
                </Button>
              </div>
              {draft.variables.map((variable) => (
                <VariableRow
                  key={variable.id}
                  variable={variable}
                  saved={keepsSavedValue(draft, variable)}
                  http={http}
                  problem={
                    problem?.field === "variable" && problem.id === variable.id
                      ? problem
                      : undefined
                  }
                  onChange={(patch) => updateVariable(variable.id, patch)}
                  onRemove={() =>
                    update({ variables: draft.variables.filter(({ id }) => id !== variable.id) })
                  }
                />
              ))}
              {dropsSavedSecrets(draft) ? (
                <p role="status" className="text-xs text-warning-foreground">
                  {http ? (
                    <T>
                      Saved secrets stay with the old address. Enter them again to send them to this
                      one.
                    </T>
                  ) : (
                    <T>
                      Saved secrets stay with the old command. Enter them again to give them to this
                      one.
                    </T>
                  )}
                </p>
              ) : null}
              <p className="text-xs text-muted-foreground">
                <T>
                  Write <code>{"${NAME}"}</code> to read a value from the environment's variables
                  instead of saving it here.
                </T>
              </p>
            </div>
            {http ? null : (
              <label className="flex items-start justify-between gap-6 text-sm">
                <span className="grid gap-0.5">
                  <span className="font-medium">
                    <T>Start with every session</T>
                  </span>
                  <span className="text-xs text-muted-foreground">
                    <T>Off, the server starts when an agent first uses it.</T>
                  </span>
                </span>
                <Switch
                  checked={draft.eager}
                  disabled={saving || startupLocked}
                  onCheckedChange={(eager) => update({ eager })}
                />
              </label>
            )}
            {removed ? (
              <ErrorText>
                <T>This MCP server no longer exists.</T>
              </ErrorText>
            ) : null}
            {failure === null ? null : <ErrorText>{failure}</ErrorText>}
          </form>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="outline" onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button type="submit" form={formId} disabled={saving || removed} aria-busy={saving}>
            {editing ? <T>Save changes</T> : <T>Add server</T>}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function ErrorText({ children }: { readonly children: ReactNode }) {
  return (
    <span role="alert" className="text-xs text-destructive-foreground">
      {children}
    </span>
  );
}

function Field({
  label,
  problem,
  children,
}: {
  readonly label: ReactNode;
  readonly problem?: McpServerDraftProblem | undefined;
  readonly children: ReactNode;
}) {
  const m = useMessages();
  return (
    <label className="grid gap-1.5 text-sm">
      <span className="font-medium">{label}</span>
      {children}
      {problem === undefined ? null : <ErrorText>{m(draftProblemCopy(problem))}</ErrorText>}
    </label>
  );
}

function VariableRow({
  variable,
  saved,
  http,
  problem,
  onChange,
  onRemove,
}: {
  readonly variable: McpVariableDraft;
  readonly saved: boolean;
  readonly http: boolean;
  readonly problem: McpServerDraftProblem | undefined;
  readonly onChange: (patch: Partial<McpVariableDraft>) => void;
  readonly onRemove: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <div className="grid gap-1">
      <div className="flex min-w-0 flex-wrap items-center gap-2 sm:flex-nowrap">
        <div className="w-full sm:w-44 sm:shrink-0">
          <Input
            dir="ltr"
            size="sm"
            value={variable.name}
            autoComplete="off"
            spellCheck={false}
            aria-label={http ? gt("Header name") : gt("Variable name")}
            aria-invalid={problem?.reason === "name" || problem?.reason === "duplicate"}
            onChange={(event) => onChange({ name: event.target.value })}
          />
        </div>
        <div className="min-w-0 flex-1">
          <Input
            dir="ltr"
            size="sm"
            type={variable.sensitive ? "password" : "text"}
            value={variable.value}
            autoComplete="off"
            spellCheck={false}
            placeholder={saved ? gt("Saved. Type to replace it.") : gt("Value")}
            aria-label={
              http
                ? gt("Value of header {name}", { name: variable.name })
                : gt("Value of {name}", { name: variable.name })
            }
            aria-invalid={problem?.reason === "value"}
            onChange={(event) => onChange({ value: event.target.value })}
          />
        </div>
        <label className="flex shrink-0 items-center gap-2 text-sm">
          <Checkbox
            checked={variable.sensitive}
            // A saved secret becomes plain text only once its value is typed again.
            disabled={saved}
            onCheckedChange={(checked) => onChange({ sensitive: checked })}
          />
          <T>Secret</T>
        </label>
        <Button
          type="button"
          size="icon-sm"
          variant="ghost-destructive"
          aria-label={http ? gt("Remove header") : gt("Remove variable")}
          onClick={onRemove}
        >
          <XIcon aria-hidden />
        </Button>
      </div>
      {problem === undefined ? null : <ErrorText>{m(draftProblemCopy(problem))}</ErrorText>}
      {isPlainTextMcpCredential(variable) ? (
        <p role="status" className="text-xs text-warning-foreground">
          <T>This looks like a credential. Turn on Secret so it isn't saved as plain text.</T>
        </p>
      ) : null}
    </div>
  );
}
