import { describe, expect, it } from "@effect/vitest";
import { mergeOmpSubagentTranscript } from "./subagentWork.ts";

describe("OMP child transcripts", () => {
  it("appends incremental messages, resets replaced transcripts, and bounds retained output", () => {
    const first = mergeOmpSubagentTranscript(undefined, {
      fromByte: 0,
      nextByte: 100,
      reset: false,
      messages: [{ role: "user", content: "Inspect this" }],
    });
    const next = mergeOmpSubagentTranscript(first, {
      fromByte: 100,
      nextByte: 200,
      reset: false,
      messages: [
        {
          role: "assistant",
          content: [
            { type: "text", text: "Found it" },
            { type: "toolCall", name: "read", arguments: { path: "app.ts" } },
          ],
        },
      ],
    });
    expect(next.steps.map((step) => step.text)).toEqual(["Inspect this", "Found it"]);
    expect(next.steps[1]?.toolCalls[0]).toEqual({ name: "read", input: '{"path":"app.ts"}' });
    expect(() =>
      mergeOmpSubagentTranscript(next, {
        fromByte: 100,
        nextByte: 300,
        reset: false,
        messages: [],
      }),
    ).toThrow();
    expect(() =>
      mergeOmpSubagentTranscript(next, { fromByte: 200, nextByte: -1, reset: false, messages: [] }),
    ).toThrow();
    const reset = mergeOmpSubagentTranscript(next, {
      fromByte: 0,
      nextByte: 10,
      reset: true,
      messages: [{ role: "assistant", content: "New" }],
    });
    expect(reset.steps.map((step) => step.text)).toEqual(["New"]);
    const large = mergeOmpSubagentTranscript(reset, {
      fromByte: 10,
      nextByte: 500,
      reset: false,
      messages: Array.from({ length: 150 }, () => ({
        role: "assistant",
        content: "x".repeat(8000),
      })),
    });
    expect(large.steps.length).toBeLessThanOrEqual(100);
    expect(JSON.stringify(large.steps).length).toBeLessThan(70000);
    expect(large.truncated).toBe(true);
    expect(large.nextByte).toBe(500);
  });
});
