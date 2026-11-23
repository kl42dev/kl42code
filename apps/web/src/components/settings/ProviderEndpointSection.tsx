import { useAtomValue } from "@effect/atom-react";
import {
  providerEndpointMutation,
  providerEndpointSourceLabels,
  readProviderEndpointSettings,
  supportsProviderEndpointCredentialKind,
  type ProviderEndpointDraft,
} from "@t3tools/client-runtime/provider-endpoint-settings";
import type {
  EnvironmentId,
  ProviderEndpointStatus,
  ProviderInstanceConfig,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input, type InputProps } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { SettingsRow, SettingsSection } from "./settingsLayout";

export function ProviderEndpointCredentialInput(props: Omit<InputProps, "type" | "autoComplete">) {
  return <Input type="password" autoComplete="new-password" spellCheck={false} {...props} />;
}

export function ProviderEndpointSection({
  environmentId,
  instanceId,
  instance,
  status,
  readOnly,
  managed,
}: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly instance: ProviderInstanceConfig;
  readonly status: ProviderEndpointStatus;
  readonly readOnly: boolean;
  readonly managed?: string | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const stored = readProviderEndpointSettings(instance);
  const settingsKey = (value: ReturnType<typeof readProviderEndpointSettings>) =>
    JSON.stringify([environmentId, instanceId, instance.driver, value]);
  const storedKey = settingsKey(stored);
  const [form, setForm] = useState<{
    readonly storedKey: string;
    readonly draft?: ProviderEndpointDraft;
    readonly saved?: { readonly key: string; readonly instance: ProviderInstanceConfig };
    readonly error?: string | undefined;
  }>({ storedKey });
  if (form.storedKey !== storedKey) {
    setForm({
      storedKey,
      ...(form.saved?.key === storedKey && form.draft ? { draft: form.draft } : {}),
    });
  }
  const savedInstance = form.saved?.instance ?? instance;
  const saved = form.saved ? readProviderEndpointSettings(savedInstance) : stored;
  const draft = form.draft ?? { ...saved, credential: "" };
  const setDraft = (draft: ProviderEndpointDraft) => setForm({ ...form, draft });
  const setError = (error: string | undefined) =>
    setForm((current) => (current.storedKey === storedKey ? { ...current, error } : current));
  const [pending, setPending] = useState(false);
  const allowed = useAtomValue(
    serverEnvironment.mutateProviderInstance.permissionAtom(environmentId),
  );
  const mutate = useAtomCommand(serverEnvironment.mutateProviderInstance, {
    reportFailure: false,
    reportDefect: false,
  });
  const disabled = readOnly || managed !== undefined || !allowed || pending;

  async function save(action: "save" | "clearCredential" | "clearEndpoint") {
    if (disabled) return;
    const submission = providerEndpointMutation(instanceId, savedInstance, draft, action);
    if ("error" in submission) {
      setError(m(submission.error));
      return;
    }
    setPending(true);
    setError(undefined);
    const result = await mutate({
      environmentId,
      input: {
        patch: {},
        providerInstanceMutation: submission.mutation,
      },
    });
    setPending(false);
    if (result._tag === "Success") {
      const updated = result.value.providerInstances[instanceId];
      const saved = updated
        ? { key: settingsKey(readProviderEndpointSettings(updated)), instance: updated }
        : undefined;
      setForm((current) =>
        current.storedKey === storedKey
          ? { storedKey, ...(saved && saved.key !== storedKey ? { saved } : {}) }
          : current,
      );
    } else {
      setError(gt("Could not save the endpoint settings."));
    }
  }

  return (
    <SettingsSection title={gt("Endpoint")}>
      <SettingsRow
        title={gt("Effective endpoint")}
        description={
          status.warning ? gt("A wider setting overrides this instance's endpoint.") : undefined
        }
        status={
          <span className="break-all">
            {status.hostname} · {m(providerEndpointSourceLabels[status.source])}
          </span>
        }
        managed={managed}
      />
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void save("save");
        }}
      >
        <SettingsRow
          title={gt("Base URL")}
          control={
            <div className="w-full min-w-0 @min-[32rem]/settings-row:w-60">
              <Input
                aria-label={gt("Base URL")}
                value={draft.baseUrl}
                onChange={(event) => setDraft({ ...draft, baseUrl: event.target.value })}
                placeholder="https://api.example.com/v1"
                spellCheck={false}
                disabled={disabled}
              />
            </div>
          }
        />
        <SettingsRow
          title={gt("Endpoint credential")}
          description={saved.credentialSet ? gt("Credential set") : gt("No credential set")}
          control={
            <div className="flex w-full min-w-0 flex-col gap-2 @min-[32rem]/settings-row:w-60">
              {supportsProviderEndpointCredentialKind(instance.driver) ? (
                <Select
                  value={draft.credentialKind}
                  disabled={disabled}
                  onValueChange={(credentialKind) => {
                    if (credentialKind === "apiKey" || credentialKind === "token")
                      setDraft({ ...draft, credentialKind });
                  }}
                >
                  <SelectTrigger aria-label={gt("Endpoint credential type")}>
                    <SelectValue>
                      {draft.credentialKind === "apiKey" ? gt("API key") : gt("Bearer token")}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="apiKey">{gt("API key")}</SelectItem>
                    <SelectItem value="token">{gt("Bearer token")}</SelectItem>
                  </SelectPopup>
                </Select>
              ) : null}
              <ProviderEndpointCredentialInput
                aria-label={gt("New endpoint credential")}
                placeholder={
                  saved.credentialSet ? gt("Replace credential") : gt("Enter credential")
                }
                value={draft.credential}
                onChange={(event) => setDraft({ ...draft, credential: event.target.value })}
                disabled={disabled}
              />
              {saved.credentialSet ? (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={disabled}
                  onClick={() => void save("clearCredential")}
                >
                  {gt("Clear credential")}
                </Button>
              ) : null}
            </div>
          }
        />
        <SettingsRow
          title={gt("Ignore the machine's provider variables")}
          control={
            <Switch
              aria-label={gt("Ignore the machine's provider variables")}
              checked={draft.ignoreMachineProviderVariables}
              onCheckedChange={(ignoreMachineProviderVariables) =>
                setDraft({ ...draft, ignoreMachineProviderVariables })
              }
              disabled={disabled}
            />
          }
        />
        <SettingsRow
          title={gt("Changes apply the next time a session starts.")}
          control={
            <div className="flex flex-wrap justify-end gap-2">
              {saved.baseUrl ? (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={disabled}
                  onClick={() => void save("clearEndpoint")}
                >
                  {gt("Clear endpoint")}
                </Button>
              ) : null}
              <Button type="submit" size="sm" disabled={disabled}>
                {gt("Save")}
              </Button>
            </div>
          }
        />
        {form.error ? (
          <p role="alert" className="px-4 py-2 text-sm text-destructive">
            {form.error}
          </p>
        ) : null}
      </form>
    </SettingsSection>
  );
}
