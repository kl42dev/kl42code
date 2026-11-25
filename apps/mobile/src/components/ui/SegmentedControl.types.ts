export interface SegmentedControlProps<Value extends number | string> {
  readonly options: readonly {
    readonly value: Value;
    readonly label: string;
    readonly accessibilityLabel?: string;
  }[];
  readonly selected: Value;
  readonly onSelect: (value: Value) => void;
  /** Compact uses a 32-point capsule; default uses 36/40; touch uses 44pt iOS / 48dp Android. */
  readonly size?: "default" | "compact" | "touch";
  readonly variant?: "standalone" | "card";
  readonly role?: "tab" | "button";
  readonly disabled?: boolean;
  readonly className?: string;
}
