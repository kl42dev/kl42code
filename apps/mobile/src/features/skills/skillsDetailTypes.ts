export interface SkillsMutationReceipt {
  readonly tone: "info" | "warning" | "error";
  readonly message: string;
}

export type SkillsDetailLeaveGuard =
  | { readonly kind: "in-flight" }
  | {
      readonly kind: "dirty";
      readonly identity: string;
      readonly title: string;
      readonly message: string;
      readonly onDiscard: () => void;
    }
  | {
      readonly kind: "step-back";
      readonly onStepBack: () => void;
    };
