import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import { ompRecordField, ompRecordString } from "./rpc.ts";

export function ompSessionLease(report: unknown, sessionId: string): "held" | "free" | "unknown" {
  const held = ompRecordField(report, "held");
  const unknown = ompRecordField(report, "unknown");
  if (
    !Array.isArray(held) ||
    !Array.isArray(unknown) ||
    !held.every((id) => typeof id === "string") ||
    !unknown.every((id) => typeof id === "string") ||
    unknown.includes(sessionId)
  )
    return "unknown";
  return held.includes(sessionId) ? "held" : "free";
}

export function ompSessionIdentityMatches(
  state: unknown,
  canonicalPath: string,
  sessionId: string,
): boolean {
  return (
    ompRecordString(state, "sessionFile") === canonicalPath &&
    ompRecordString(state, "sessionId") === sessionId
  );
}

const decodeSessionLine = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
export function ompSessionHeaderId(content: string): string | undefined {
  const lines = content.split("\n", 2);
  const first = Option.getOrUndefined(decodeSessionLine(lines[0] ?? ""));
  const header =
    ompRecordString(first, "type") === "title"
      ? Option.getOrUndefined(decodeSessionLine(lines[1] ?? ""))
      : first;
  return ompRecordString(header, "type") === "session" ? ompRecordString(header, "id") : undefined;
}

const OMP_EPHEMERAL_MODEL_CHANGE_ROLE = "fallback";

interface ParsedOmpSessionEntry {
  readonly id: string;
  readonly parentId: string | null;
  readonly activeLeafId: string | null | undefined;
  readonly raw: unknown;
}

function sessionEntryLeafId(entry: ParsedOmpSessionEntry): string | null {
  return entry.activeLeafId !== undefined ? entry.activeLeafId : entry.id;
}

/**
 * Mirrors OMP's `resolveSessionLeafId` + `buildSessionContext` + `getRestorableSessionModels`
 * so a cold policy probe can size the model OMP will actually restore on `switch_session`.
 */
export function ompSessionRestorableModels(
  content: string,
  options?: { readonly requireUniformBranch?: boolean },
): ReadonlyArray<string> | "ambiguous" {
  const entries: ParsedOmpSessionEntry[] = [];
  const byId = new Map<string, ParsedOmpSessionEntry>();
  for (const rawLine of content.split("\n")) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    const parsed = Option.getOrUndefined(decodeSessionLine(line));
    const type = ompRecordString(parsed, "type");
    if (type === undefined || type === "session" || type === "title") continue;
    const id = ompRecordString(parsed, "id");
    if (id === undefined || id.length === 0) continue;
    const parentRaw = ompRecordField(parsed, "parentId");
    const parentId = typeof parentRaw === "string" && parentRaw.length > 0 ? parentRaw : null;
    const activeLeafRaw = ompRecordField(parsed, "activeLeafId");
    const activeLeafId =
      activeLeafRaw === null ? null : typeof activeLeafRaw === "string" ? activeLeafRaw : undefined;
    const entry: ParsedOmpSessionEntry = { id, parentId, activeLeafId, raw: parsed };
    entries.push(entry);
    byId.set(id, entry);
  }
  const last = entries.at(-1);
  if (last === undefined) return [];

  let leafId = sessionEntryLeafId(last);
  if (leafId !== null && leafId !== last.id && !byId.has(leafId)) {
    leafId = null;
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const candidate = entries[index]!;
      if (sessionEntryLeafId(candidate) === candidate.id) {
        leafId = candidate.id;
        break;
      }
    }
  }
  if (leafId === null) return [];

  const branch: ParsedOmpSessionEntry[] = [];
  const visited = new Set<string>();
  let cursor: string | null = leafId;
  while (cursor !== null && !visited.has(cursor)) {
    visited.add(cursor);
    const current = byId.get(cursor);
    if (current === undefined) break;
    branch.push(current);
    cursor = current.parentId;
  }
  branch.reverse();

  const models: Record<string, string> = {};
  const observedModels = new Set<string>();
  let hasExplicitDefault = false;
  let lastRole: string | undefined;
  for (const entry of branch) {
    const type = ompRecordString(entry.raw, "type");
    if (type === "model_change") {
      const explicitModel = ompRecordString(entry.raw, "model");
      const legacyProvider = ompRecordString(entry.raw, "provider");
      const legacyModelId = ompRecordString(entry.raw, "modelId");
      const model =
        explicitModel ??
        (legacyProvider !== undefined && legacyModelId !== undefined
          ? `${legacyProvider}/${legacyModelId}`
          : undefined);
      const role = ompRecordString(entry.raw, "role") ?? "default";
      if (model !== undefined && model.length > 0) {
        models[role] = model;
        if (role === "default") hasExplicitDefault = true;
        if (role !== OMP_EPHEMERAL_MODEL_CHANGE_ROLE) observedModels.add(model);
      }
      lastRole = role;
    } else if (type === "message") {
      const message = ompRecordField(entry.raw, "message");
      if (ompRecordString(message, "role") === "assistant") {
        const provider = ompRecordString(message, "provider");
        const model = ompRecordString(message, "model");
        if (
          provider !== undefined &&
          model !== undefined &&
          provider.length > 0 &&
          model.length > 0 &&
          model !== "<synthetic>"
        ) {
          const slug = `${provider}/${model}`;
          observedModels.add(slug);
          if (!hasExplicitDefault) models["default"] = slug;
        }
      }
    }
  }

  if (options?.requireUniformBranch === true && observedModels.size > 1) return "ambiguous";

  const defaultModel = models["default"];
  if (
    lastRole === undefined ||
    lastRole === "default" ||
    lastRole === OMP_EPHEMERAL_MODEL_CHANGE_ROLE
  ) {
    return defaultModel === undefined ? [] : [defaultModel];
  }
  const roleModel = models[lastRole];
  if (roleModel === undefined) return defaultModel === undefined ? [] : [defaultModel];
  if (defaultModel === undefined || roleModel === defaultModel) return [roleModel];
  return [roleModel, defaultModel];
}
