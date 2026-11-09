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
