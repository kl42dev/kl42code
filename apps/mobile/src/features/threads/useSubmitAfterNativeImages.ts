import { useEffect, useEffectEvent, useRef, useState } from "react";
import type { RuntimeRequestId } from "@t3tools/contracts";
import type { ComposerDeliverySubmission } from "@t3tools/client-runtime/state/composer-dispatch";
import { composerApprovalIdsMatch } from "@t3tools/client-runtime/state/thread-requests";

export function useSubmitAfterNativeImages(props: {
  readonly draftKey: string;
  readonly readResetGeneration: () => number;
  readonly blocked: boolean;
  readonly readPendingApprovalIds: () => ReadonlyArray<RuntimeRequestId>;
  readonly onApprovalChanged: () => void;
  readonly onPasteImages: (uris: ReadonlyArray<string>) => Promise<boolean>;
  readonly onSubmit: (submission: ComposerDeliverySubmission) => void;
}) {
  type HeldSend = {
    readonly draftKey: string;
    readonly generation: number;
    readonly submission: ComposerDeliverySubmission;
  };
  const pendingCount = useRef(0);
  const failed = useRef(false);
  const heldSend = useRef<HeldSend | null>(null);
  const [releasedSend, setReleasedSend] = useState<HeldSend | null>(null);
  const consumedSend = useRef<HeldSend | null>(null);
  const sendReleased = useEffectEvent((held: HeldSend) => {
    if (held.draftKey !== props.draftKey || held.generation !== props.readResetGeneration()) return;
    if (!composerApprovalIdsMatch(props.readPendingApprovalIds(), held.submission.approvalIds)) {
      props.onApprovalChanged();
      return;
    }
    props.onSubmit(held.submission);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- submits from the render where the native images joined the draft
  useEffect(() => {
    if (!releasedSend || props.blocked || consumedSend.current === releasedSend) return;
    consumedSend.current = releasedSend;
    sendReleased(releasedSend);
  }, [releasedSend, props.blocked]);
  return {
    deferSend: (submission: ComposerDeliverySubmission) => {
      if (pendingCount.current === 0) return false;
      heldSend.current = {
        draftKey: props.draftKey,
        generation: props.readResetGeneration(),
        submission,
      };
      return true;
    },
    pasteImages: (uris: ReadonlyArray<string>) => {
      if (pendingCount.current === 0) failed.current = false;
      pendingCount.current += 1;
      const finish = (success: boolean) => {
        if (!success) failed.current = true;
        pendingCount.current -= 1;
        if (pendingCount.current === 0) {
          const held = heldSend.current;
          heldSend.current = null;
          if (held && !failed.current) setReleasedSend(held);
        }
      };
      return props.onPasteImages(uris).then(finish, (error: unknown) => {
        finish(false);
        throw error;
      });
    },
  };
}
