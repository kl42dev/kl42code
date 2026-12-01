import type {
  LibraryBlockedMcpComponent,
  LibraryLockedComponent,
  LibrarySelectionEntry,
} from "@t3tools/contracts/library";
import { useGT } from "gt-react";

import { useSkillsReason } from "./SkillsFeedback";

export function SelectionEntryText({ entry }: { readonly entry: LibrarySelectionEntry }) {
  const gt = useGT();
  return (
    <>
      {entry.packageId} · {entry.revisionId} ·{" "}
      {entry.componentIds?.join(", ") ?? gt("Whole package")}
    </>
  );
}

export function LockedComponents({
  components,
}: {
  readonly components: readonly LibraryLockedComponent[];
}) {
  const gt = useGT();
  if (!components.length) return null;
  return (
    <ul className="space-y-1">
      {components.map((component) => (
        <li
          key={JSON.stringify([component.packageId, component.revisionId, component.componentId])}
        >
          {component.exposedName} · {component.packageId}/{component.componentId} ·{" "}
          {component.revisionId} · {component.digest} ·{" "}
          {component.via === "dependency" ? gt("Dependency") : gt("Selected")}
        </li>
      ))}
    </ul>
  );
}

export function BlockedMcp({
  components,
}: {
  readonly components: readonly LibraryBlockedMcpComponent[];
}) {
  const gt = useGT();
  const reason = useSkillsReason();
  if (!components.length) return null;
  return (
    <ul className="space-y-1">
      {components.map((component) => (
        <li
          key={JSON.stringify([component.packageId, component.revisionId, component.componentId])}
        >
          {gt("Blocked MCP")} · {component.packageId}/{component.componentId} ·{" "}
          {component.revisionId}
          {component.reason ? <> · {reason(component.reason)}</> : null}
        </li>
      ))}
    </ul>
  );
}
