// @effect-diagnostics globalTimers:off -- the standalone host owns its idle timeout outside the Effect runtime.
import type { PiDurableWorkCounts } from "@t3tools/contracts/piDurableHost";

export const IDLE_EXIT_MS = 30 * 60 * 1000;

export const hasWork = (counts: PiDurableWorkCounts) =>
  counts.active > 0 || counts.background > 0 || counts.parked > 0;

export function makeIdleExit(onIdle: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  return {
    update(attached: boolean, counts: PiDurableWorkCounts) {
      if (attached || hasWork(counts)) {
        cancel();
      } else {
        timer ??= setTimeout(onIdle, IDLE_EXIT_MS);
      }
    },
    cancel,
  };
}
