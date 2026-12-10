import type { ConnectSkillsScopeRef } from "./connectRegistry.ts";
import type { Detail, PanelDetail } from "./skillsActionPanel.ts";
import type { createSkillsCheckoutActions } from "./skillsCheckoutActions.ts";
import type { createSkillsFileActions } from "./skillsFileActions.ts";
import type { SkillsRowRef } from "./skillsManager.ts";
import {
  skillCapability,
  type SkillsCapability,
  type SkillsConnectActions,
  type SkillsOperationOffer,
  type SkillsProjectedDetail,
  type SkillsPackageTarget,
  type SkillsPinsView,
  type SkillsUnavailable,
} from "./skillsManagerTypes.ts";
import type { createSkillsPinEdits } from "./skillsPinEdits.ts";
import type { createSkillsSelectionActions } from "./skillsSelectionActions.ts";
import type { SkillsSources } from "./skillsSources.ts";
import type { SkillsDeliveryRow } from "./skillsSourceRows.ts";

type Reason = SkillsUnavailable | null;
type Describer<A extends (...args: never[]) => { describe: unknown }> = Pick<
  ReturnType<A>,
  "describe"
>;

export function createSkillsDetailProjection({
  pins,
  files,
  checkout,
  selection,
  blocked,
  pinBlocked,
  packageToolsReason,
  rowToolsReason,
  actionRow,
  spaceLabel,
  operationOffers,
}: {
  pins: Describer<typeof createSkillsPinEdits>;
  files: Describer<typeof createSkillsFileActions>;
  checkout: Describer<typeof createSkillsCheckoutActions>;
  selection: Describer<typeof createSkillsSelectionActions>;
  blocked: () => Reason;
  pinBlocked: () => Reason;
  packageToolsReason: (target: SkillsPackageTarget) => Reason;
  rowToolsReason: (ref: SkillsRowRef, source?: ConnectSkillsScopeRef) => Reason;
  actionRow: SkillsSources["row"];
  spaceLabel: SkillsSources["spaceLabel"];
  operationOffers: (
    detail: Detail<"local"> | Detail<"inventory">,
  ) => readonly SkillsOperationOffer[];
}) {
  return function projectDetail(
    current: PanelDetail | null,
    visible: boolean,
    editing: SkillsPinsView | null,
    writeLock: SkillsCapability,
    remote: (ref: SkillsConnectActions["ref"]) => SkillsConnectActions,
    deliveryRow: SkillsDeliveryRow,
  ): SkillsProjectedDetail | null {
    switch (current?.kind) {
      case "pins":
        return visible ? pins.describe(editing ?? current, pinBlocked()) : current;
      case "inventory":
        return { ...files.describe(current, deliveryRow), operations: operationOffers(current) };
      case "checkout":
        return checkout.describe(current, writeLock);
      case "local":
        return {
          ...selection.describe(current),
          operations: operationOffers(current),
          tools: skillCapability(blocked() ?? rowToolsReason(current.ref)),
        };
      case "package":
        return {
          ...current,
          tools: skillCapability(packageToolsReason(current.target)),
          ...(current.target.kind === "connect" && {
            spaceLabel: spaceLabel(current.target.scope),
          }),
          remoteActions: current.actions.map((ref) => remote(ref)),
        };
      case "connect":
        return {
          ...current,
          tools: skillCapability(
            blocked() ??
              rowToolsReason(
                current.row.ref,
                current.action?.source ?? actionRow(current.row.ref)?.package?.source,
              ),
          ),
          remoteActions: current.row.chips.map(({ ref }) => remote(ref)),
        };
      case "pull":
      case "publish": {
        const source =
          current.kind === "pull" ? current.review.ref.source : current.review.destination;
        return { ...current, spaceLabel: spaceLabel(source.scope, source) };
      }
      default:
        return current;
    }
  };
}
