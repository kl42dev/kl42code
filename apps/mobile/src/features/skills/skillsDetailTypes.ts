export interface SkillsDirtyDraft {
  readonly title: string;
  readonly message: string;
  readonly discard: () => void;
}

export type SkillsDetailLeaveGuard =
  | { readonly kind: "in-flight" }
  | { readonly kind: "step-back"; readonly onStepBack: () => void }
  | {
      readonly kind: "dirty";
      readonly identity: string;
      readonly title: string;
      readonly message: string;
      readonly onDiscard: () => void;
    };
