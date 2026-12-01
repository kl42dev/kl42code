export interface SkillsDirtyDraft {
  readonly title: string;
  readonly message: string;
  readonly discard: () => void;
}

export type SkillsDetailLeaveGuard =
  | { readonly kind: "step-back"; readonly onStepBack: () => void }
  | {
      readonly kind: "dirty";
      readonly identity: string;
      readonly title: string;
      readonly message: string;
      readonly onDiscard: () => void;
    };

/**
 * Runs an async Skills write outside React component syntax so React Compiler
 * compiles the component while pending state is still guaranteed to clear in `finally`.
 */
export async function runWithFinally(
  work: () => Promise<void>,
  onError: () => void,
  onFinally: () => void,
): Promise<void> {
  try {
    await work();
  } catch {
    onError();
  } finally {
    onFinally();
  }
}
