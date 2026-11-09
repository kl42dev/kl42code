import type { OrchestrationV2NativeChildStep } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { ompRecordField, ompRecordString } from "./rpc.ts";

const decodeTranscript = Schema.decodeUnknownSync(
  Schema.Struct({
    fromByte: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
    nextByte: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
    reset: Schema.Boolean,
    messages: Schema.Array(Schema.Unknown),
  }),
);

export interface OmpSubagentTranscript {
  readonly nextByte: number;
  readonly steps: ReadonlyArray<OrchestrationV2NativeChildStep>;
  readonly truncated: boolean;
}

export function mergeOmpSubagentTranscript(
  previous: OmpSubagentTranscript | undefined,
  input: unknown,
): OmpSubagentTranscript {
  const result = decodeTranscript(input);
  if (
    result.fromByte !== (result.reset ? 0 : (previous?.nextByte ?? 0)) ||
    result.nextByte < result.fromByte
  ) {
    throw new Error("Invalid Omp child transcript cursor");
  }
  const steps = result.reset ? [] : [...(previous?.steps ?? [])];
  let truncated = !result.reset && (previous?.truncated ?? false);
  if (result.messages.length > 100) truncated = true;
  for (const message of result.messages.slice(-100)) {
    const role = ompRecordString(message, "role");
    if (role === undefined) continue;
    const content = ompRecordField(message, "content");
    const blocks = Array.isArray(content) ? content : [];
    const text =
      typeof content === "string"
        ? content
        : blocks
            .flatMap((block) => {
              const type = ompRecordString(block, "type");
              const value =
                type === "text"
                  ? ompRecordString(block, "text")
                  : type === "thinking"
                    ? ompRecordString(block, "thinking")
                    : undefined;
              return value === undefined ? [] : [value];
            })
            .join("\n");
    const toolCalls = blocks
      .flatMap((block) => {
        const name = ompRecordString(block, "name");
        return ompRecordString(block, "type") === "toolCall" && name !== undefined
          ? [
              {
                name: name.slice(0, 256),
                input: JSON.stringify(ompRecordField(block, "arguments") ?? {}).slice(0, 4096),
              },
            ]
          : [];
      })
      .slice(0, 16);
    if (text.length > 8192) truncated = true;
    steps.push({
      index: (steps.at(-1)?.index ?? -1) + 1,
      type: role,
      status: null,
      text: text.slice(0, 8192) || null,
      toolCalls,
    });
  }
  let bytes = 0;
  let keep = steps.length;
  for (let index = steps.length - 1; index >= 0; index--) {
    bytes += Buffer.byteLength(JSON.stringify(steps[index]), "utf8");
    if (bytes > 65536 || steps.length - index > 100) break;
    keep = index;
  }
  if (keep > 0) truncated = true;
  return { nextByte: result.nextByte, steps: steps.slice(keep), truncated };
}
