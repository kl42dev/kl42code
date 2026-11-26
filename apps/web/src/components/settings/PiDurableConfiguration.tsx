import {
  getPiDurableConfig,
  parsePiDurableModelConfig,
  piDurableInstanceConfig,
} from "@t3tools/client-runtime/managed-provider-host";
import { isSecretReference, type EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { useGT } from "gt-react";
import { useState } from "react";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { SecretSourceInput, useSecretSources } from "./SecretSourceInput";
import { SettingsRow } from "./settingsLayout";

export function PiDurableConfiguration({
  value,
  onChange,
  environmentId,
  managed,
}: {
  readonly value: unknown;
  readonly onChange: (value: Record<string, unknown>) => void;
  readonly environmentId: EnvironmentId;
  readonly managed?: { readonly keys: ReadonlySet<string>; readonly reason: string } | undefined;
}) {
  const gt = useGT();
  const sources = useSecretSources(environmentId);
  const config = getPiDurableConfig(value);
  const encoded = JSON.stringify(config.model, null, 2);
  const [draft, setDraft] = useState<{ readonly source: string; readonly text: string }>();
  const model = draft?.source === encoded ? draft.text : encoded;
  const validModel = parsePiDurableModelConfig(model);
  const credentialLabel = gt("API key reference");
  return (
    <>
      <SettingsRow
        title={gt("Model configuration")}
        description={gt(
          "The built-in OpenAI catalog uses the default configuration. A compatible endpoint needs its own model list.",
        )}
        managed={managed?.keys.has("model") ? managed.reason : undefined}
      >
        <div className="mt-2 grid gap-1">
          <Textarea
            aria-label={gt("Model configuration")}
            aria-invalid={Option.isNone(validModel)}
            spellCheck={false}
            value={model}
            onChange={(event) => setDraft({ source: encoded, text: event.target.value })}
            onBlur={() => {
              if (Option.isSome(validModel) && model !== encoded)
                onChange(piDurableInstanceConfig(value, { model: validModel.value }));
            }}
          />
          {Option.isNone(validModel) ? (
            <p className="text-xs text-destructive">
              {gt("Enter a valid Pi Durable model configuration.")}
            </p>
          ) : null}
        </div>
      </SettingsRow>
      <SettingsRow
        title={credentialLabel}
        managed={managed?.keys.has("credential") ? managed.reason : undefined}
        control={
          <SecretSourceInput
            aria-label={credentialLabel}
            value={isSecretReference(config.credential) ? config.credential : ""}
            sources={sources}
            environmentId={environmentId}
            referenceOnly
            onSecretChange={(credential) =>
              onChange(piDurableInstanceConfig(value, { credential }))
            }
          />
        }
      />
      <SettingsRow
        title={gt("Allow Full access")}
        description={gt("Pi Durable currently requires Full access to start work.")}
        managed={managed?.keys.has("fullAccessOptIn") ? managed.reason : undefined}
        control={
          <Switch
            aria-label={gt("Allow Full access")}
            checked={config.fullAccessOptIn === true}
            onCheckedChange={(fullAccessOptIn) =>
              onChange(piDurableInstanceConfig(value, { fullAccessOptIn }))
            }
          />
        }
      />
    </>
  );
}
