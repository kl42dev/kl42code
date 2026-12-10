import type { SkillInventoryPlacementSummary } from "@t3tools/contracts";
import {
  SkillPlacementLeaf,
  type SkillPlacementAction,
  type SkillPlacementDestination,
} from "@t3tools/contracts/skillOperations";
import * as Schema from "effect/Schema";
import type { Detail } from "./skillsActionPanel.ts";
import { skillPlacementReady, type SkillsAuthority } from "./skillsAuthority.ts";
import type { SkillsView } from "./skillsManager.ts";
import {
  skillCapability,
  skillOperationCapability as cap,
  type SkillsOperationIntent,
  type SkillsOperationOffer,
  type SkillsOperationOfferId,
  type SkillsOperationUnavailable,
  type SkillsUnlistedPlacement,
} from "./skillsManagerTypes.ts";
import { cleanDisplayText } from "./skillsOperationText.ts";
import type { SkillsSources } from "./skillsSources.ts";

const isSkillPlacementLeaf = Schema.is(SkillPlacementLeaf);
const environment = { kind: "environment" } as const;
let sequence = 0;
type Descriptor = {
  view: SkillsOperationOffer;
  action: SkillPlacementAction | null;
  bound: object | null;
};

export function createSkillsOperationOffers(
  read: () => SkillsView,
  auth: SkillsAuthority,
  sources: SkillsSources,
  busy: () => boolean,
) {
  let previous = new Map<string, Descriptor>();
  let projected = new Map<string, Descriptor>();
  const ready = () =>
    read().visible && skillPlacementReady(auth.value(), read().context.environmentId);
  const canShowUnlisted = () =>
    ready() &&
    read().tab !== "library" &&
    read().tab !== "connect" &&
    auth.allows("previewSkillOperation");
  const reason = () => (busy() ? "busy" : auth.allows("previewSkillOperation") ? null : "denied");
  function checkout(): SkillPlacementDestination {
    const { project, checkout, thread } = read().launch;
    if (!project || checkout === null) return environment;
    return checkout === "worktree" && thread
      ? { kind: "checkout", projectId: project.projectId, threadId: thread.threadId }
      : { kind: "registered", projectId: project.projectId };
  }
  function offer(
    intent: SkillsOperationIntent,
    destination: SkillPlacementDestination,
    name: string | null,
    action: SkillPlacementAction | null,
    bound: object | null,
    unavailable: SkillsOperationUnavailable | null = null,
  ): SkillsOperationOffer {
    const project = read().launch.project;
    const projectName = cleanDisplayText(project?.title ?? project?.projectId ?? "", 80);
    const blocked = reason() ?? unavailable;
    const view = {
      intent,
      destination:
        destination.kind === "environment"
          ? environment
          : {
              kind:
                destination.kind === "checkout"
                  ? ("thread-checkout" as const)
                  : ("project" as const),
              projectName,
            },
      skillName: name === null ? null : cleanDisplayText(name, 80),
      modes:
        intent === "install"
          ? [
              { mode: "copy" as const, capability: cap(blocked) },
              {
                mode: "link" as const,
                capability: cap(
                  blocked ?? (destination.kind === "checkout" ? "link-needs-registered" : null),
                ),
              },
            ]
          : [],
      claudeAliasOption: intent === "setup" && destination.kind === "registered",
      capability: cap(blocked),
    };
    const key = JSON.stringify([destination, action, view]);
    const old = previous.get(key);
    const value =
      old?.bound === bound
        ? old.view
        : { ...view, id: String(++sequence) as SkillsOperationOfferId };
    projected.set(key, { view: value, action, bound });
    return value;
  }

  function scopeOffers() {
    if (!ready()) return [];
    if (read().tab === "environment")
      return [offer("setup", environment, null, { kind: "setup", destination: environment }, null)];
    const destination = checkout();
    return read().tab === "project" && destination.kind === "registered"
      ? [
          offer(
            "setup",
            destination,
            null,
            { kind: "setup", destination, claudeAlias: false },
            null,
          ),
        ]
      : [];
  }

  function placementOffers(
    p: SkillInventoryPlacementSummary,
    name: string | null,
    bound: object | null,
  ) {
    const destination = read().tab === "environment" ? environment : checkout();
    const placementId = p.placementId;
    if (p.mode === "copy")
      return [
        offer(
          "remove-copy",
          destination,
          name,
          { kind: "remove-copy", placementId, overwriteEdited: false },
          bound,
        ),
      ];
    const intents =
      p.intent === "unlinked"
        ? (["relink", "forget"] as const)
        : p.observation === "missing"
          ? (["relink", "unlink"] as const)
          : (["unlink"] as const);
    return intents.map((kind) => offer(kind, destination, name, { kind, placementId }, bound));
  }

  function detailOffers(detail: Detail<"local"> | Detail<"inventory">, bound: object) {
    if (!ready()) return [];
    if (detail.kind === "local") {
      const component = detail.revision.components.find(
        ({ id, kind }) => id === detail.ref.componentId && kind === "skill",
      );
      if (!component) return [];
      const { packageId, revisionId } = detail.ref;
      const source = { packageId, revisionId, componentId: component.id };
      const leaf = component.path.split("/").at(-1) ?? "";
      const local = checkout();
      return (local.kind === "environment" ? [environment] : [environment, local]).map(
        (destination) =>
          offer(
            "install",
            destination,
            component.exposedName,
            { kind: "install-copy", source, destination, leaf },
            bound,
            isSkillPlacementLeaf(leaf) ? null : "invalid-name",
          ),
      );
    }
    const row = sources.row(detail.row.ref)?.inventory;
    if (!row?.placement) return [];
    const p = row.placement;
    const result = placementOffers(p, row.name, bound);
    if (p.intent !== "active") return result;
    const data = sources.placementData();
    const local = data.local.flatMap((entry) => {
      const { ref, name } = entry.view;
      return ref.kind === "local" && ref.componentId !== null
        ? [
            {
              source: {
                packageId: ref.packageId,
                revisionId: ref.revisionId,
                componentId: ref.componentId,
              },
              name,
              at: data.importedAt(entry),
            },
          ]
        : [];
    });
    const desired = local.filter(({ source }) => source.revisionId === p.desiredRevisionId);
    const exactName = desired.filter(({ name }) => name === row.name);
    const linked = exactName.length === 1 ? exactName[0] : desired.length === 1 ? desired[0] : null;
    const owner = p.mode === "copy" ? row.copyLineage : linked?.source;
    const matches = (entry: (typeof local)[number]) =>
      entry.source.packageId === owner?.packageId && entry.source.componentId === owner.componentId;
    const baseline = desired.find(matches)?.at;
    const source = local
      .filter(
        (entry) =>
          matches(entry) &&
          entry.source.revisionId !== p.desiredRevisionId &&
          (baseline != null
            ? entry.at !== null && Date.parse(entry.at) > Date.parse(baseline)
            : entry.at !== null || entry.source.revisionId < p.desiredRevisionId),
      )
      .sort(
        (a, b) =>
          (b.at === null ? -Infinity : Date.parse(b.at)) -
            (a.at === null ? -Infinity : Date.parse(a.at)) ||
          a.source.revisionId.localeCompare(b.source.revisionId),
      )[0]?.source;
    const base = source ? { kind: "update" as const, placementId: p.placementId, source } : null;
    const action = !base
      ? null
      : p.mode === "copy"
        ? { ...base, mode: "copy" as const, overwriteEdited: false }
        : { ...base, mode: "link" as const };
    result.unshift(
      offer(
        "update",
        read().tab === "environment" ? environment : checkout(),
        row.name,
        action,
        bound,
        !data.complete ? "catalog-pending" : action ? null : "not-applicable",
      ),
    );
    return result;
  }

  function unlisted(): readonly SkillsUnlistedPlacement[] {
    if (!canShowUnlisted()) return [];
    const { inventory, page, local } = sources.placementData();
    const listed = new Set(inventory.map((r) => r.inventory?.placement?.placementId));
    return (page?.placements ?? [])
      .filter((p) => !listed.has(p.placementId))
      .map((p) => {
        const name =
          local.find(
            ({ view }) => view.ref.kind === "local" && view.ref.revisionId === p.desiredRevisionId,
          )?.localPackageName ?? null;
        return {
          id: p.placementId,
          mode: p.mode,
          intent: p.intent,
          observation: p.observation,
          name: name
            ? { kind: "package", displayName: cleanDisplayText(name, 80) }
            : { kind: "library-skill" },
          operations: placementOffers(p, name, null),
        };
      });
  }

  return {
    scopeOffers,
    detailOffers,
    unlisted,
    historyCapability: () =>
      skillCapability(
        !ready()
          ? "unsupported"
          : busy()
            ? "busy"
            : auth.allows("listSkillOperations")
              ? null
              : "denied",
      ),
    placementsTruncated: () =>
      canShowUnlisted() && sources.placementData().page?.placementsTruncated === true,
    beginProjection() {
      projected = new Map();
    },
    endProjection() {
      previous = projected;
    },
    resolve: (id: SkillsOperationOfferId) =>
      [...previous.values()].find(({ view }) => view.id === id),
  };
}
