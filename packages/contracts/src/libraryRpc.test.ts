import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import library from "./__fixtures__/skillsS1Library.json" with { type: "json" };
import {
  LibraryCheckoutLockInput,
  LibraryListSkillSummariesInput,
  LibraryOperationError,
  LibrarySkillSummaryPage,
  LibrarySkillSummaryRecord,
} from "./libraryRpc.ts";

describe("Library skills wire format", () => {
  it("round-trips first and subsequent requests, index states, and revision statuses", () => {
    const decodeInput = Schema.decodeUnknownSync(LibraryListSkillSummariesInput);
    const encodeInput = Schema.encodeSync(LibraryListSkillSummariesInput);
    for (const input of [library.first, library.limit, library.resume]) {
      expect(encodeInput(decodeInput(input))).toEqual(input);
    }
    const decodePage = Schema.decodeUnknownSync(LibrarySkillSummaryPage);
    const encodePage = Schema.encodeSync(LibrarySkillSummaryPage);
    for (const page of [library.indexing, library.indexTooLarge, library.page, library.final]) {
      expect(encodePage(decodePage(page))).toEqual(page);
    }
    const decodeRecord = Schema.decodeUnknownSync(LibrarySkillSummaryRecord);
    const encodeRecord = Schema.encodeSync(LibrarySkillSummaryRecord);
    for (const record of library.statuses) {
      expect(encodeRecord(decodeRecord(record))).toEqual(record);
    }
    const decodeError = Schema.decodeUnknownSync(LibraryOperationError);
    const encodeError = Schema.encodeSync(LibraryOperationError);
    for (const error of [library.cursorError, library.wrongCheckout]) {
      expect(encodeError(decodeError(error))).toEqual(error);
    }
  });

  it("validates names and the paging bounds", () => {
    const decodeRecord = Schema.decodeUnknownSync(LibrarySkillSummaryRecord);
    const skill = library.page.items[0]!;
    expect(decodeRecord({ ...skill, skillName: " Review ", description: " A change " })).toEqual({
      ...skill,
      description: "A change",
    });
    expect(() => decodeRecord({ ...skill, skillName: " " })).toThrow();
    expect(() => decodeRecord({ ...skill, packageName: "" })).toThrow();
    expect(() => decodeRecord({ ...skill, description: " " })).toThrow();
    const decodeInput = Schema.decodeUnknownSync(LibraryListSkillSummariesInput);
    expect(() => decodeInput({ ...library.limit, limit: 251 })).toThrow();
    expect(() => decodeInput({ ...library.resume, cursor: "not/a/cursor" })).toThrow();
  });

  it("keeps checkout lock writes registered-checkout only", () => {
    const decode = Schema.decodeUnknownSync(LibraryCheckoutLockInput);
    const input = {
      ...library.inspect,
      expectedGeneration: 0,
      expectedSelectionDigest: library.page.items[0]!.revisionId,
    };
    expect(decode({ ...input, ...library.inspectThread })).toEqual(input);
  });
});
