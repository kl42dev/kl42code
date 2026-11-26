import { cn } from "../../lib/utils";

export function UsageMeter(props: {
  readonly fill: number;
  readonly ticks: readonly number[];
  readonly tone?: "error" | "warning" | null;
  readonly muted?: boolean;
}) {
  return (
    <span
      aria-hidden
      className="relative block h-[3px] rounded-full bg-muted-foreground/30 dark:bg-muted-foreground/20"
    >
      {props.fill > 0 ? (
        <span
          className={cn(
            "absolute inset-y-0 left-0 rounded-full",
            props.tone === "error"
              ? "bg-error"
              : props.tone === "warning"
                ? "bg-warning"
                : props.muted
                  ? "bg-muted-foreground"
                  : "bg-foreground/80",
          )}
          style={{ width: `max(${props.fill}%, 6px)` }}
        />
      ) : null}
      {props.ticks.map((tick) => (
        <span
          key={tick}
          className="absolute -top-[3px] h-[9px] w-px -translate-x-1/2 bg-foreground/75"
          style={{ left: `clamp(0.5px, ${tick}%, calc(100% - 0.5px))` }}
        />
      ))}
    </span>
  );
}
