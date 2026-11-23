import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";
import {
  THREAD_INSTRUCTION_CHANNELS,
  THREAD_INSTRUCTION_CONDITIONS,
  THREAD_INSTRUCTION_IDS,
  THREAD_INSTRUCTIONS_SOURCES,
  ThreadInstructionsReadResult,
} from "./threadInstructions.ts";

const decodeResult = Schema.decodeUnknownSync(ThreadInstructionsReadResult);
const knownSection = {
  id: THREAD_INSTRUCTION_IDS[0],
  channel: THREAD_INSTRUCTION_CHANNELS[0],
  conditions: [THREAD_INSTRUCTION_CONDITIONS[0]],
  text: "Instructions.",
  utf8Bytes: 13,
};
const knownResult = {
  driver: "future-driver",
  source: THREAD_INSTRUCTIONS_SOURCES[0],
  sections: [knownSection],
};

it.each([
  ["id", { ...knownResult, sections: [{ ...knownSection, id: "future-section" }] }],
  ["channel", { ...knownResult, sections: [{ ...knownSection, channel: "future-channel" }] }],
  [
    "condition",
    { ...knownResult, sections: [{ ...knownSection, conditions: ["future-condition"] }] },
  ],
  ["source", { ...knownResult, source: "future-source" }],
] as const)("decodes an unfamiliar instruction %s from a newer server", (_, result) => {
  expect(decodeResult(result)).toEqual(result);
});
