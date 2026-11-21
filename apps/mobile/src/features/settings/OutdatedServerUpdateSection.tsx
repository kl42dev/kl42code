import { useGT, useMessages } from "gt-react-native";
import { useAtom, useAtomValue } from "@effect/atom-react";
import { serverUpdateFailureText } from "@t3tools/client-runtime/state/server";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useState } from "react";
import { TextInput, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import {
  describeOutdatedServer,
  serverEnvironment,
  updateOutdatedServer,
} from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ListActionRow as SettingsActionRow } from "../../components/ui/ListActionRow";
import { SettingsSection } from "./components/SettingsSection";
import {
  environmentReleaseCheckAtom,
  releaseCheckError,
  releaseCheckValue,
} from "./environmentUpdateCheck";

import { supportsExactEnvironmentUpdate } from "./environment-maintenance";

export function OutdatedServerUpdateSection({
  environmentId,
  label,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}) {
  const gt = useGT();
  const messages = useMessages();
  const describe = useAtomCommand(describeOutdatedServer, { reportFailure: false });
  const update = useAtomCommand(updateOutdatedServer, { reportFailure: false });
  const state = useAtomValue(serverEnvironment.updateStateAtom(environmentId));
  const [checkResult, startCheck] = useAtom(environmentReleaseCheckAtom(environmentId));
  const release = releaseCheckValue(checkResult);
  const checking = checkResult.waiting;
  // Starting an update replaces a failed check's message with the update's own state.
  const [exactSupported, setExactSupported] = useState<boolean | null>(null);
  const [readingSupport, setReadingSupport] = useState(false);
  const [exactVersion, setExactVersion] = useState("");
  const [checkErrorDismissed, setCheckErrorDismissed] = useState(false);
  const error = checkErrorDismissed ? null : releaseCheckError(checkResult);
  const busy = checking || readingSupport || state.status === "running";

  function check() {
    if (busy) return;
    setCheckErrorDismissed(false);
    startCheck(async () => {
      const description = await describe(environmentId);
      if (AsyncResult.isFailure(description)) throw squashAtomCommandFailure(description);
      return description.value.serverVersion;
    });
  }

  async function checkExactSupport() {
    if (busy) return;
    setReadingSupport(true);
    const description = await describe(environmentId);
    setReadingSupport(false);
    if (AsyncResult.isFailure(description)) {
      Dialog.alert(
        gt("Could not read server version"),
        String(squashAtomCommandFailure(description)),
      );
      return;
    }
    setExactSupported(supportsExactEnvironmentUpdate(description.value.capabilities));
  }

  function requestUpdate(targetVersion: string | null | undefined, exact = false) {
    if (busy || !targetVersion) return;
    Dialog.alert(
      gt("Update {environment}?", { environment: label }),
      gt(
        "Install {product} {version}. {product} restarts on that machine and reconnects. Running threads may be interrupted.",
        { product: "T3 Code", version: targetVersion },
      ),
      [
        { text: gt("Cancel"), style: "cancel" },
        {
          text: gt("Update", { $context: "verb, install an update" }),
          onPress: async () => {
            setCheckErrorDismissed(true);
            const description = await describe(environmentId);
            if (AsyncResult.isFailure(description)) {
              Dialog.alert(
                gt("Could not read server version"),
                String(squashAtomCommandFailure(description)),
              );
              return;
            }
            if (exact && !supportsExactEnvironmentUpdate(description.value.capabilities)) {
              setExactSupported(false);
              Dialog.alert(
                gt("Exact version unavailable"),
                gt(
                  "Install the matching build directly on this machine. Exact updates require the background service.",
                ),
              );
              return;
            }
            void update({
              environmentId,
              input: { targetVersion },
              fromVersion: description.value.serverVersion,
            });
          },
        },
      ],
    );
  }

  return (
    <SettingsSection title="T3 Code">
      <View className="gap-1 p-4">
        <Text className="text-base text-foreground">
          {release
            ? gt("Version {version}", { version: release.fromVersion })
            : gt("Update required")}
        </Text>
        <Text className="text-sm text-foreground-muted">
          {state.status === "running"
            ? state.stage === "resuming"
              ? gt("Restarting and reconnecting…")
              : state.stage === "installing"
                ? gt("Installing update…")
                : gt("Downloading update…")
            : release
              ? release.targetVersion
                ? gt("Public version {version} is available.", { version: release.targetVersion })
                : gt("No newer public release was found.")
              : gt("This app needs a newer version of {product} on this machine.", {
                  product: "T3 Code",
                })}
        </Text>
        {error || state.status === "failed" ? (
          <Text selectable accessibilityRole="alert" className="text-sm text-danger-foreground">
            {error ?? (state.status === "failed" ? serverUpdateFailureText(state, messages) : null)}
          </Text>
        ) : null}
      </View>
      <SettingsActionRow
        icon="arrow.clockwise"
        label={gt("Check public releases")}
        disabled={busy}
        loading={checking}
        onPress={check}
      />
      {release?.targetVersion ? (
        <SettingsActionRow
          icon="arrow.up.circle"
          label={
            state.status === "failed"
              ? gt("Retry update")
              : gt("Update to {version}", { version: release.targetVersion })
          }
          disabled={busy}
          loading={state.status === "running"}
          onPress={() => requestUpdate(release?.targetVersion)}
        />
      ) : null}
      <SettingsActionRow
        icon="info.circle"
        label={gt("Check exact-version support")}
        disabled={busy}
        loading={readingSupport}
        onPress={() => void checkExactSupport()}
      />
      {exactSupported === false ? (
        <Text className="p-4 text-sm text-foreground-muted">
          {gt(
            "Exact updates require the background service. For a desktop-managed server, install the matching desktop build on this machine.",
          )}
        </Text>
      ) : null}
      {exactSupported === true ? (
        <View className="gap-2 p-4">
          <Text className="text-sm text-foreground-muted">
            {gt(
              "For a private build, enter its exact desktop version. Configure the private update mirror on this machine first. Public release checks do not discover private builds.",
            )}
          </Text>
          <TextInput
            accessibilityLabel={gt("Exact server version")}
            value={exactVersion}
            onChangeText={setExactVersion}
            autoCapitalize="none"
            autoCorrect={false}
            editable={!busy}
            placeholder={gt("Exact version from your desktop build")}
            className="rounded-lg border border-border p-3 text-foreground"
          />
          <SettingsActionRow
            icon="arrow.up.circle"
            label={gt("Install exact version")}
            disabled={busy || !exactVersion.trim()}
            onPress={() => requestUpdate(exactVersion.trim(), true)}
          />
        </View>
      ) : null}
    </SettingsSection>
  );
}
