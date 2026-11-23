import { defineDoc, section, type ConversationId, type Tx } from "@earendil-works/pi-durable";
import {
  PI_DURABLE_INSTRUCTION_NAMES,
  PiDurableInstructionSections,
  type PiDurableBinding,
  type PiDurableInstructionPart,
} from "@t3tools/contracts/piDurableHost";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { HostError } from "../protocol/management.ts";

export interface InstructionRevision {
  readonly revision: string;
  readonly sections: PiDurableInstructionSections;
}

const InstructionDoc = defineDoc<{
  revision?: string;
  sections: Array<PiDurableInstructionSections[number]>;
}>({
  kind: "t3.instructions",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ sections: [] }),
  checkpointWhen: () => true,
});

export const instructionSections = PI_DURABLE_INSTRUCTION_NAMES.map((name) =>
  section(
    name,
    async ({ conversationId, read }, context) => {
      const instructions = await read.snapshot(InstructionDoc, conversationId, context);
      return instructions?.sections.find((entry) => entry.name === name)?.text;
    },
    { tag: name === "execution" },
  ),
);

export async function replaceInstructions(
  tx: Tx,
  conversationId: ConversationId,
  input: InstructionRevision,
  guard: () => void,
) {
  const instructions = await tx.doc(InstructionDoc, conversationId);
  guard();
  instructions.revision = input.revision;
  instructions.sections = [...input.sections];
}

const decodeSections = Schema.decodeUnknownOption(
  Schema.fromJsonString(PiDurableInstructionSections),
);
const bindingKey = ({ storageId, conversationId }: PiDurableBinding) =>
  `${storageId}:${conversationId}`;

export function makeInstructionStaging() {
  const buffers = new Map<
    string,
    {
      revision: string;
      count: number;
      parts: string[];
      complete?: InstructionRevision;
    }
  >();
  return {
    add({ binding, revision, count, index, text }: PiDurableInstructionPart) {
      const key = bindingKey(binding);
      let buffer = buffers.get(key);
      if (index === 0) {
        if (buffer === undefined && buffers.size >= 16)
          throw new HostError({ code: "session-busy" });
        buffer = { revision, count, parts: [] };
        buffers.set(key, buffer);
      }
      if (
        buffer === undefined ||
        buffer.revision !== revision ||
        buffer.count !== count ||
        index >= count ||
        buffer.parts.length !== index
      ) {
        throw new HostError({ code: "instruction-unavailable" });
      }
      buffer.parts.push(text);
      if (buffer.parts.length !== count) return;
      const decoded = decodeSections(buffer.parts.join(""));
      if (Option.isNone(decoded)) {
        buffers.delete(key);
        throw new HostError({ code: "instruction-unavailable" });
      }
      buffer.parts = [];
      buffer.complete = { revision, sections: decoded.value };
    },
    get(binding: PiDurableBinding, revision: string | undefined) {
      const complete = buffers.get(bindingKey(binding))?.complete;
      return complete?.revision === revision ? complete : undefined;
    },
    release(binding: PiDurableBinding, revision?: string) {
      const key = bindingKey(binding);
      if (revision === undefined || buffers.get(key)?.revision === revision) buffers.delete(key);
    },
    clear: () => buffers.clear(),
  };
}
