import { useAtomValue } from "@effect/atom-react";
import {
  managedHostRecoveryError,
  retryProviderHostRecoveryLabel,
} from "@t3tools/client-runtime/managed-provider-host";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, RetryProviderHostRecoveryInput } from "@t3tools/contracts";
import { useMessages } from "gt-react-native";
import { useState } from "react";
import { serverEnvironment } from "../state/server";
import { useAtomCommand } from "../state/use-atom-command";
import { ControlPill } from "./ui/ControlPill";
import * as Dialog from "./ui/Dialog";

export function RetryProviderHostRecoveryButton({
  environmentId,
  target,
  disabled = false,
}: {
  readonly environmentId: EnvironmentId;
  readonly target: RetryProviderHostRecoveryInput;
  readonly disabled?: boolean;
}) {
  const m = useMessages();
  const command = serverEnvironment.retryProviderHostRecovery;
  const allowed = useAtomValue(command.permissionAtom(environmentId));
  const retry = useAtomCommand(command, { reportFailure: false });
  const [pending, setPending] = useState(false);

  if (!allowed) return null;

  async function run() {
    if (!allowed || disabled || pending) return;
    setPending(true);
    const result = await retry({ environmentId, input: target });
    setPending(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      Dialog.alert(managedHostRecoveryError(squashAtomCommandFailure(result), m));
    }
  }

  return (
    <ControlPill
      variant="pill"
      label={m(retryProviderHostRecoveryLabel)}
      disabled={pending || disabled}
      onPress={() => void run()}
    />
  );
}
