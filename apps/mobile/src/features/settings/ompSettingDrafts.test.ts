import { ProjectId, type OmpSettingEntry } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import {
  isOmpDraftUnsaved,
  reduceOmpSettingDrafts,
  type OmpSettingDraftEvent,
  type OmpSettingDrafts,
} from "./ompSettingDrafts";

const PROJECT = ProjectId.make("project-1");

function entry(
  path: string,
  value: unknown,
  extra: Partial<OmpSettingEntry> = {},
): OmpSettingEntry {
  return {
    path,
    tab: "general",
    kind: "text",
    valueType: "record",
    label: path,
    description: "",
    value,
    isSet: true,
    visible: true,
    ...extra,
  };
}

function run(events: ReadonlyArray<OmpSettingDraftEvent>, start: OmpSettingDrafts = {}) {
  return events.reduce(reduceOmpSettingDrafts, start);
}

const edit = (path: string, text: string, scope: ProjectId | null = null) =>
  ({ type: "edit", scope, path, text }) as const;

it.each([
  [
    "a failed save",
    { type: "save", scope: null, path: "a", text: "{", succeeded: false },
    { "machine:a": "{" },
  ],
  ["a successful save", { type: "save", scope: null, path: "a", text: "{", succeeded: true }, {}],
  [
    "a failed reset",
    { type: "reset", scope: null, path: "a", succeeded: false },
    { "machine:a": "{" },
  ],
  ["a successful reset", { type: "reset", scope: null, path: "a", succeeded: true }, {}],
  ["a failed reload", { type: "load", scope: null, settings: null }, { "machine:a": "{" }],
  [
    "a reload that still stores another value",
    { type: "load", scope: null, settings: [entry("a", { old: 1 })] },
    { "machine:a": "{" },
  ],
] satisfies ReadonlyArray<[string, OmpSettingDraftEvent, OmpSettingDrafts]>)(
  "keeps or drops an edit after %s",
  (_name, event, expected) => {
    expect(run([edit("a", "{"), event])).toEqual(expected);
  },
);

it("drops a draft once a reload stores exactly that text", () => {
  expect(
    run([
      edit("a", '{"new":1}'),
      { type: "load", scope: null, settings: [entry("a", { new: 1 })] },
    ]),
  ).toEqual({});
});

it("keeps text typed while a save ran", () => {
  expect(
    run([
      edit("a", "first"),
      edit("a", "second"),
      { type: "save", scope: null, path: "a", text: "first", succeeded: true },
    ]),
  ).toEqual({ "machine:a": "second" });
});

it("keeps each scope's drafts across a scope switch and return", () => {
  const drafts = run([
    edit("a", "machine edit"),
    edit("a", "project edit", PROJECT),
    // Loading the project settles only that scope's drafts.
    { type: "load", scope: PROJECT, settings: [entry("a", "stored")] },
    { type: "load", scope: null, settings: null },
  ]);
  expect(drafts).toEqual({ "machine:a": "machine edit", "project-1:a": "project edit" });
});

it("leaves other settings' drafts when one save completes", () => {
  expect(
    run([
      edit("a", "one"),
      edit("b", "two"),
      { type: "save", scope: null, path: "a", text: "one", succeeded: true },
      { type: "reset", scope: null, path: "c", succeeded: true },
    ]),
  ).toEqual({ "machine:b": "two" });
});

it("settles an edit that returns to the stored value but never a credential", () => {
  const stored = entry("a", "same");
  const secret = entry("key", undefined, { secret: true });
  const drafts = run([
    edit("a", "same"),
    edit("key", ""),
    { type: "settle", scope: null, entry: stored },
    { type: "settle", scope: null, entry: secret },
  ]);
  expect(drafts).toEqual({ "machine:key": "" });
  expect(isOmpDraftUnsaved(stored, "same")).toBe(false);
  expect(isOmpDraftUnsaved(stored, "other")).toBe(true);
  expect(isOmpDraftUnsaved(secret, "")).toBe(true);
});
