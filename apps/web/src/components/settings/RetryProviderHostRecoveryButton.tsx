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
import { useMessages } from "gt-react";
import { useState } from "react";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";

export function RetryProviderHostRecoveryButton({
  environmentId,
  target,
  readOnly,
  disabled = false,
}: {
  readonly environmentId: EnvironmentId;
  readonly target: RetryProviderHostRecoveryInput;
  readonly readOnly?: boolean;
  readonly disabled?: boolean;
}) {
  const m = useMessages();
  const command = serverEnvironment.retryProviderHostRecovery;
  const allowed = useAtomValue(command.permissionAtom(environmentId));
  const retry = useAtomCommand(command, { reportFailure: false });
  const [pending, setPending] = useState(false);

  if (readOnly || !allowed) return null;

  async function run() {
    if (!allowed || pending || disabled) return;
    setPending(true);
    const result = await retry({ environmentId, input: target });
    setPending(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: managedHostRecoveryError(squashAtomCommandFailure(result), m),
      });
    }
  }

  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      disabled={pending || disabled}
      aria-busy={pending}
      onClick={() => void run()}
    >
      {m(retryProviderHostRecoveryLabel)}
    </Button>
  );
}
