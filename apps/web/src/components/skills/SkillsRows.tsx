import { LegendList } from "@legendapp/list/react";
import type {
  SkillsConnectSpaceLabel,
  SkillsCopyIdentity,
  SkillsInventoryPin,
  SkillsManagerAdapter,
  SkillsManagerRow,
  SkillsManagerSnapshot,
  SkillsRemoteChip,
  SkillsRowRef,
} from "@t3tools/client-runtime/state/skillsManager";
import { msg, useGT, useMessages } from "gt-react";
import { useRef } from "react";

import { Badge } from "../ui/badge";
import { SkillsAction, useSkillsFeedback } from "./SkillsFeedback";
import { operationModes, SkillsOperationOffers } from "./SkillsOperation";
import type { SkillsViewProps } from "./useSkillsManager";

const badgeLabels: Readonly<Record<string, string>> = {
  held: msg("Held"),
  workspace: msg("Workspace"),
  user: msg("Personal"),
  "built-in": msg("Built-in"),
  admin: msg("Admin"),
  managed: msg("Managed"),
  plugin: msg("Plugin"),
  "account-synced": msg("Synced"),
  trash: msg("Trash"),
  neutral: msg("Shared skills"),
  unknown: msg("Unknown source"),
  package: msg("Package"),
  private: msg("Personal"),
  empty: msg("Empty"),
  incomplete: msg("Incomplete"),
  "manifest-invalid": msg("Manifest invalid"),
  "too-large": msg("Manifest too large"),
  "manifest-missing": msg("Manifest missing"),
};

const emptyLabels = {
  "signed-out": msg("Sign in to browse Connect skills."),
  loading: msg("Loading…"),
  "no-match": msg("No matching skills."),
  "nothing-here": msg("No skills here yet."),
  unavailable: msg("Skill results are unavailable."),
} satisfies Record<NonNullable<SkillsManagerSnapshot["emptyReason"]>, string>;

export function useSkillBadgeLabel() {
  const resolve = useMessages();
  return (tag: string) =>
    resolve((Object.hasOwn(badgeLabels, tag) && badgeLabels[tag]) || badgeLabels.unknown!);
}

export function useSkillChipLabel() {
  const gt = useGT();
  return (chip: SkillsRemoteChip) =>
    chip.ref.source.scope === "private" ? gt("Personal") : chip.displayName;
}

export function useSkillSpaceLabel() {
  const gt = useGT();
  return (label: SkillsConnectSpaceLabel) => {
    switch (label.kind) {
      case "account":
        return gt("Connect", { $context: "product name" });
      case "personal":
        return gt("Personal");
      case "legacy-team":
      case "unresolved-team":
        return gt("Team");
      case "team":
        return label.displayName;
    }
  };
}

export function SkillsCopyLabel({ identity }: { readonly identity: SkillsCopyIdentity }) {
  const gt = useGT();
  const badge = useSkillBadgeLabel();
  return (
    <p className="text-xs wrap-anywhere text-muted-foreground">
      {badge(identity.provenance)} · {gt("Copy {id}", { id: identity.copyId })}
      {identity.path ? (
        <>
          {" "}
          · <code dir="auto">{identity.path}</code>
        </>
      ) : null}
    </p>
  );
}

export function SkillsPinButton({
  adapter,
  pin,
  rowRef,
}: {
  readonly adapter: SkillsManagerAdapter;
  readonly pin: SkillsInventoryPin;
  readonly rowRef: SkillsRowRef;
}) {
  const gt = useGT();
  const feedback = useSkillsFeedback();
  return (
    <SkillsAction
      capability={pin.toggle}
      pressed={pin.pinned}
      onClick={() => void adapter.togglePin(rowRef, pin.key).then(feedback)}
    >
      {pin.pinned ? gt("Unpin {name}", { name: pin.key }) : gt("Pin {name}", { name: pin.key })}
    </SkillsAction>
  );
}

const rowKey = (row: SkillsManagerRow) => row.id;
// Eleven rows at the minimum of 3rem already exceed the 32rem viewport cap.
const maxUnvirtualizedRows = 10;

export function SkillsRows({ adapter, snapshot }: SkillsViewProps) {
  const gt = useGT();
  const resolve = useMessages();
  const { emptyReason, rows } = snapshot;
  const previousRow = useRef<string | undefined>(undefined);
  const restoreFocus = (list: HTMLElement | null) => {
    if (!list) return;
    const id = previousRow.current;
    queueMicrotask(() => {
      if (!id || !list.isConnected || document.activeElement !== document.body) return;
      const row = list.querySelector(`[data-row-id="${CSS.escape(id)}"]`);
      (row?.querySelector<HTMLElement>("[data-skills-detail-trigger]:enabled") ?? list).focus();
    });
    return () => {
      const row = list.querySelector<HTMLElement>("[data-row-id]:focus-within");
      previousRow.current = row?.dataset.rowId;
    };
  };
  if (emptyReason) {
    return (
      <p role="status" className="py-3 text-sm text-muted-foreground">
        {resolve(emptyLabels[emptyReason])}
      </p>
    );
  }
  const listProps = { role: "list", "aria-label": gt("Skill results"), tabIndex: -1 };
  if (rows.length <= maxUnvirtualizedRows) {
    return (
      <div
        {...listProps}
        ref={restoreFocus}
        className="min-w-0 max-h-[min(60vh,32rem)] overflow-x-hidden overflow-y-auto overscroll-y-contain"
      >
        {rows.map((row) => (
          <SkillsRow key={row.id} row={row} adapter={adapter} />
        ))}
      </div>
    );
  }
  return (
    <LegendList
      data={rows}
      keyExtractor={rowKey}
      renderItem={({ item }) => <SkillsRow row={item} adapter={adapter} />}
      estimatedItemSize={72}
      drawDistance={50}
      recycleItems={false}
      {...listProps}
      ref={(list) => restoreFocus(list?.getScrollableNode() ?? null)}
      className="h-[min(60vh,32rem)] min-h-0 min-w-0 overflow-x-hidden overscroll-y-contain"
    />
  );
}

function SkillsRow({
  row,
  adapter,
}: {
  readonly row: SkillsManagerRow;
  readonly adapter: SkillsManagerAdapter;
}) {
  const gt = useGT();
  const label = useSkillBadgeLabel();
  const chipLabel = useSkillChipLabel();
  const spaceLabel = useSkillSpaceLabel();
  return (
    <div
      role="listitem"
      data-row-id={row.id}
      className="min-w-0 space-y-1.5 border-b border-border p-2.5"
    >
      <div className="flex flex-wrap items-start gap-2">
        <SkillsAction
          capability={row.open}
          opensDetail
          variant="ghost"
          onClick={() => adapter.openDetail(row.ref)}
        >
          {row.name}
        </SkillsAction>
        {row.pin ? <SkillsPinButton adapter={adapter} pin={row.pin} rowRef={row.ref} /> : null}
        {row.pinChoices?.map((pin) => (
          <SkillsPinButton key={pin.key} adapter={adapter} pin={pin} rowRef={row.ref} />
        ))}
        {row.tools.reason !== "not-applicable" ? (
          <SkillsAction
            capability={row.tools}
            opensDetail
            size="xs"
            onClick={() => adapter.openPackageTools(row.ref)}
          >
            {gt("Package tools")}
          </SkillsAction>
        ) : null}
      </div>
      {row.description ? (
        <p className="text-sm wrap-anywhere text-muted-foreground">{row.description}</p>
      ) : null}
      {row.copyIdentity ? <SkillsCopyLabel identity={row.copyIdentity} /> : null}
      <div className="flex flex-wrap items-start gap-1.5">
        {row.deliveryBadge === "delivered-by-t3" ? (
          <Badge variant="secondary">{gt("Delivered by T3")}</Badge>
        ) : null}
        {row.badges
          .filter((badge) => badge !== row.copyIdentity?.provenance)
          .map((badge) => (
            <Badge key={badge} size="sm" variant="secondary">
              {label(badge)}
            </Badge>
          ))}
        {row.spaceLabel ? (
          <Badge size="sm" variant="secondary">
            {spaceLabel(row.spaceLabel)}
          </Badge>
        ) : null}
        {row.connectActions.map((action) => {
          const chip = row.chips.find(
            (entry) => entry.ref.source.scope === action.ref.source.scope,
          );
          const source = chip ? chipLabel(chip) : gt("Connect registry");
          return (
            <div key={action.ref.source.scope} className="space-y-1">
              <SkillsAction
                capability={action.open}
                opensDetail
                size="xs"
                label={gt("{name} in {source}", { name: row.name, source })}
                onClick={() => adapter.openDetail(row.ref, action.ref.source)}
              >
                {source}
              </SkillsAction>
              <details>
                <summary className="cursor-pointer text-xs text-muted-foreground">
                  {gt("Revision actions")}
                </summary>
                <div className="flex flex-wrap items-start gap-1 pt-1">
                  <SkillsAction
                    capability={action.tools}
                    opensDetail
                    size="xs"
                    onClick={() => adapter.openPackageTools(row.ref, action.ref.source)}
                  >
                    {gt("Package tools")}
                  </SkillsAction>
                  <SkillsAction
                    capability={action.continueHead}
                    size="xs"
                    onClick={() => adapter.continueHead(action.ref)}
                  >
                    {gt("Continue revision")}
                  </SkillsAction>
                </div>
              </details>
            </div>
          );
        })}
      </div>
    </div>
  );
}

const placementIntent = { active: msg("Active placement"), unlinked: msg("Unlinked") };
const placementObservation = {
  present: msg("Present"),
  missing: msg("Missing"),
  conflict: msg("Conflict"),
  unverified: msg("Unverified"),
};

export function SkillsUnlistedPlacements({ adapter, snapshot }: SkillsViewProps) {
  const gt = useGT();
  const resolve = useMessages();
  const { unlistedPlacements, unlistedPlacementsTruncated } = snapshot;
  if (!unlistedPlacements?.length && !unlistedPlacementsTruncated) return null;
  return (
    <section aria-label={gt("Other placements")} className="space-y-2 pt-2">
      <h3 className="font-medium">{gt("Other placements")}</h3>
      <ul className="space-y-2">
        {unlistedPlacements.map(({ id, name, mode, intent, observation, operations }) => (
          <li
            key={id}
            className="space-y-1 rounded-lg border border-border p-2 text-sm wrap-anywhere"
          >
            <p dir="auto" className="font-medium">
              {name.kind === "package" ? name.displayName : gt("Library skill")}
            </p>
            <p className="text-muted-foreground">
              {resolve(operationModes[mode])} · {resolve(placementIntent[intent])} ·{" "}
              {resolve(placementObservation[observation])}
            </p>
            <SkillsOperationOffers offers={operations} adapter={adapter} />
          </li>
        ))}
      </ul>
      {unlistedPlacementsTruncated ? (
        <p className="text-sm text-muted-foreground">
          {gt("Some placements could not be listed.")}
        </p>
      ) : null}
    </section>
  );
}
