import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ThreadId, ThreadInstructionSection } from "@t3tools/contracts";
import {
  createThreadInstructionsAtomFamily,
  describeThreadInstruction,
  formatThreadInstructionSize,
  summarizeThreadInstructions,
  type ThreadInstructionsState,
} from "@t3tools/client-runtime/thread-instructions";
import { useGT, useLocale, useMessages } from "gt-react";
import { ChevronRightIcon } from "lucide-react";
import { cn } from "~/lib/utils";
import { serverEnvironment } from "~/state/server";
import { ScrollArea } from "../ui/scroll-area";

const threadInstructions = createThreadInstructionsAtomFamily(
  serverEnvironment.readThreadInstructions,
);

export function useThreadInstructions(target: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | undefined;
  readonly active: boolean;
  readonly capability: boolean;
}) {
  return useAtomValue(threadInstructions(target));
}

export function ActivePromptT3Instructions(props: {
  readonly state: ThreadInstructionsState;
  readonly selected: ThreadInstructionSection | null;
  readonly onSelect: (section: ThreadInstructionSection) => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const locale = useLocale();
  const { state } = props;
  if (state.kind === "hidden") return null;
  const total = state.kind === "ready" ? summarizeThreadInstructions(state.sections) : null;

  return (
    <section aria-label={gt("T3")} className="mx-2.5 mb-2.5 rounded-lg border bg-muted/30">
      <div className="space-y-1 px-2.5 py-2">
        <div className="flex flex-wrap items-baseline justify-between gap-x-2">
          <h3 className="text-xs font-semibold">{gt("T3")}</h3>
          {total ? (
            <p className="text-xs text-muted-foreground tabular-nums">
              {gt("{count, plural, one {{count} section} other {{count} sections}} · {size}", {
                count: total.count,
                size: formatThreadInstructionSize(total.utf8Bytes, locale, resolve),
              })}
            </p>
          ) : null}
        </div>
        <p className="text-xs text-muted-foreground" role="status">
          {state.kind === "loading"
            ? gt("Reading T3 instructions…")
            : state.kind === "error"
              ? gt("Could not read T3 instructions.")
              : state.source === "live-mcp-session"
                ? gt("Based on the running session.")
                : gt("Based on settings for the next session.")}
        </p>
        {total?.count === 0 ? (
          <p className="text-xs text-muted-foreground">
            {gt("No T3 instructions for this thread.")}
          </p>
        ) : null}
      </div>
      {state.kind === "ready" && state.sections.length > 0 ? (
        <ul className="divide-y border-t">
          {state.sections.map((section) => {
            const { name, primaryReason, size } = describeThreadInstruction(
              section,
              resolve,
              locale,
            );
            const selected = props.selected === section;
            return (
              <li key={section.id}>
                <button
                  type="button"
                  aria-current={selected ? "true" : undefined}
                  className={cn(
                    "flex w-full items-center gap-2 px-2.5 py-2 text-left hover:bg-accent/60 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
                    selected && "bg-accent/70",
                  )}
                  onClick={() => props.onSelect(section)}
                >
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm font-medium wrap-anywhere">{name}</span>
                    {primaryReason ? (
                      <span className="block text-xs wrap-anywhere text-muted-foreground">
                        {primaryReason}
                      </span>
                    ) : null}
                  </span>
                  <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                    {size}
                  </span>
                  <ChevronRightIcon
                    aria-hidden="true"
                    className="size-3.5 shrink-0 text-muted-foreground"
                  />
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}

export function ActivePromptT3InstructionDetail({
  section,
}: {
  readonly section: ThreadInstructionSection;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const locale = useLocale();
  const { name, size, channel, reasons } = describeThreadInstruction(section, resolve, locale);

  return (
    <ScrollArea className="min-h-0 flex-1">
      <div className="space-y-4 p-5">
        <div className="space-y-0.5">
          <h3 className="text-sm font-semibold wrap-anywhere">{name}</h3>
          <p className="text-xs text-muted-foreground">{gt("Read-only · {size}", { size })}</p>
        </div>
        <dl className="space-y-2 text-xs">
          <div>
            <dt className="font-medium">{gt("Delivery")}</dt>
            <dd className="wrap-anywhere text-muted-foreground">{channel}</dd>
          </div>
          {reasons.length > 0 ? (
            <div>
              <dt className="font-medium">{gt("Why it’s included")}</dt>
              <dd className="wrap-anywhere text-muted-foreground">{reasons.join(" · ")}</dd>
            </div>
          ) : null}
        </dl>
        <pre className="rounded-lg border bg-muted/40 p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap select-text wrap-anywhere">
          {section.text}
        </pre>
      </div>
    </ScrollArea>
  );
}
