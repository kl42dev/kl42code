import {
  BrokerMcpDefinition,
  LIBRARY_MCP_DEFINITION_MAX_BYTES,
  LegacyLibraryMcpDefinition,
  parseUnambiguousJson,
  type LibraryBlockedMcpComponent,
  type LibraryBlockedMcpReason,
  type LibraryComponentId,
  type LibraryPackageId,
  type LibraryPackageRevision,
  type LibraryRevisionFile,
  type LibraryRevisionId,
} from "@t3tools/contracts/library";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { mcpDefinitionPath } from "./libraryProjectionPlan.ts";

const decodeLegacyMcpDefinition = Schema.decodeUnknownOption(LegacyLibraryMcpDefinition, {
  onExcessProperty: "error",
});
const decodeBrokerMcpDefinition = Schema.decodeUnknownOption(BrokerMcpDefinition, {
  onExcessProperty: "error",
});
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

const compareCodeUnits = (left: string, right: string) =>
  left < right ? -1 : left > right ? 1 : 0;

export type LibraryMcpAdmissionDecision =
  | { readonly admitted: true }
  | { readonly admitted: false; readonly reason: LibraryBlockedMcpReason };

/**
 * Fail-closed V1 admission: only strictly valid legacy stdio definitions (<= 64 KiB, unambiguous
 * JSON, no excess keys) are admitted. Valid portable broker HTTP/stdio definitions block with
 * `broker-required`; everything else blocks with an explicit readable reason.
 */
export function classifyMcpDefinitionBytes(input: {
  readonly bytes: Uint8Array | null;
  readonly requiredSecrets: ReadonlyArray<string>;
}): LibraryMcpAdmissionDecision {
  if (input.bytes === null) {
    return { admitted: false, reason: "definition-missing" };
  }
  if (input.bytes.byteLength > LIBRARY_MCP_DEFINITION_MAX_BYTES) {
    return { admitted: false, reason: "definition-too-large" };
  }
  let text: string;
  try {
    text = utf8Decoder.decode(input.bytes);
  } catch {
    return { admitted: false, reason: "definition-invalid" };
  }
  const parsed = parseUnambiguousJson(text);
  if (!parsed.ok) {
    return { admitted: false, reason: "definition-invalid" };
  }
  const value = parsed.value;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { admitted: false, reason: "definition-invalid" };
  }
  const record = value as Record<string, unknown>;
  const hasBrokerIndicator =
    "url" in record || ("type" in record && record.type !== "stdio") || "activation" in record;
  if (hasBrokerIndicator) {
    const broker = decodeBrokerMcpDefinition(record);
    if (broker._tag === "None") {
      return { admitted: false, reason: "definition-invalid" };
    }
    if (broker.value.type === "http" && broker.value.auth === "secret") {
      const declared = new Set(input.requiredSecrets);
      const undeclared = Object.values(broker.value.headers).some(
        (binding) => !declared.has(binding.secret),
      );
      if (undeclared) {
        return { admitted: false, reason: "definition-invalid" };
      }
    }
    return { admitted: false, reason: "broker-required" };
  }
  const legacy = decodeLegacyMcpDefinition(record);
  if (legacy._tag === "None") {
    return { admitted: false, reason: "definition-invalid" };
  }
  return { admitted: true };
}

export interface LibraryMcpAdmissionCandidate {
  readonly packageId: LibraryPackageId;
  readonly revisionId: LibraryRevisionId;
  readonly componentId: LibraryComponentId;
}

// Untraced: called inside PackageLibrary.resolveEntries and LibrarySessionPreparation.prepare spans.
export const collectBlockedMcpComponents = Effect.fnUntraced(function* <E>(input: {
  readonly candidates: ReadonlyArray<LibraryMcpAdmissionCandidate>;
  readonly resolveRevision: (ref: {
    readonly packageId: LibraryPackageId;
    readonly revisionId: LibraryRevisionId;
  }) => LibraryPackageRevision;
  readonly readDefinitionBytes: (
    ref: { readonly packageId: LibraryPackageId; readonly revisionId: LibraryRevisionId },
    file: LibraryRevisionFile,
  ) => Effect.Effect<Uint8Array, E>;
}) {
  const seen = new Set<string>();
  const blocked: Array<LibraryBlockedMcpComponent> = [];
  for (const candidate of input.candidates) {
    const key = `${candidate.packageId}\u0000${candidate.revisionId}\u0000${candidate.componentId}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const revision = input.resolveRevision(candidate);
    const component = revision.components.find((item) => item.id === candidate.componentId);
    if (component === undefined || component.kind !== "mcp-server") continue;

    const definitionPath = mcpDefinitionPath(revision, component);
    if (definitionPath === null) {
      blocked.push({
        packageId: candidate.packageId,
        revisionId: candidate.revisionId,
        componentId: candidate.componentId,
        reason: "definition-missing",
      });
      continue;
    }
    const file = revision.files.find((item) => item.path === definitionPath);
    if (file === undefined) {
      blocked.push({
        packageId: candidate.packageId,
        revisionId: candidate.revisionId,
        componentId: candidate.componentId,
        reason: "definition-missing",
      });
      continue;
    }
    if (file.size > LIBRARY_MCP_DEFINITION_MAX_BYTES) {
      blocked.push({
        packageId: candidate.packageId,
        revisionId: candidate.revisionId,
        componentId: candidate.componentId,
        reason: "definition-too-large",
      });
      continue;
    }
    const bytes = yield* input.readDefinitionBytes(candidate, file);
    const decision = classifyMcpDefinitionBytes({
      bytes,
      requiredSecrets: component.requiredSecrets,
    });
    if (!decision.admitted) {
      blocked.push({
        packageId: candidate.packageId,
        revisionId: candidate.revisionId,
        componentId: candidate.componentId,
        reason: decision.reason,
      });
    }
  }
  return blocked.toSorted(
    (left, right) =>
      compareCodeUnits(left.packageId, right.packageId) ||
      compareCodeUnits(left.componentId, right.componentId) ||
      compareCodeUnits(left.revisionId, right.revisionId),
  );
});
