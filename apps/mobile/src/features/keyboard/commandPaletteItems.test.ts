import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { filterCommandPaletteItems, type CommandPaletteItem } from "./commandPaletteItems";
import {
  hasFocusedThreadTasksOpener,
  openFocusedThreadTasks,
  registerFocusedThreadTasksOpener,
} from "./hardwareKeyboardCommands";

const NOW = Date.UTC(2026, 9, 23);

function item(
  key: string,
  title: string,
  kind: CommandPaletteItem["kind"],
  searchTerms: string[] = [],
): CommandPaletteItem {
  return {
    key,
    title,
    kind,
    searchTerms,
    ...(kind === "thread" ? { threadSearch: { title, activityAt: NOW } } : {}),
    run: () => {},
  };
}

const items = [
  item("new", "New thread in…", "action", ["project", "create"]),
  item("settings", "Open settings", "action", ["preferences"]),
  item("project", "Mobile app", "project", ["/workspaces/mobile", "new thread"]),
  item("siva:one", "Keyboard shortcuts", "thread"),
  item("mac:one", "Mobile app layout", "thread"),
];
const keys = (results: ReadonlyArray<{ readonly key: string }>) =>
  results.map((entry) => entry.key);

describe("filterCommandPaletteItems", () => {
  it("ranks like the web palette, whole words first, with every token required", () => {
    // A thread active today outranks a project that matches as well, but not
    // one whose whole name was typed.
    expect(keys(filterCommandPaletteItems(items, "mobile", [], NOW))).toEqual([
      "mac:one",
      "project",
    ]);
    expect(keys(filterCommandPaletteItems(items, " MOBILE app ", [], NOW))).toEqual([
      "project",
      "mac:one",
    ]);
    expect(keys(filterCommandPaletteItems(items, "keyboard short", [], NOW))).toEqual(["siva:one"]);
  });

  it("lists message matches after the other results, once, except in actions-only mode", () => {
    const results = filterCommandPaletteItems(items, "layout", ["siva:one", "mac:one"], NOW);
    expect(results.map((entry) => [entry.key, entry.fromMessages ?? false])).toEqual([
      ["mac:one", false],
      ["siva:one", true],
    ]);
    expect(filterCommandPaletteItems(items, "> layout", ["siva:one"], NOW)).toEqual([]);
  });

  it("matches the Tasks action when searching tasks or agent", () => {
    const withTasks = [
      ...items,
      item("tasks", "Tasks", "action", ["agent", "tasks", "running", "queue", "stop", "inspector"]),
    ];
    expect(keys(filterCommandPaletteItems(withTasks, "tasks", [], NOW))).toContain("tasks");
    expect(keys(filterCommandPaletteItems(withTasks, "agent", [], NOW))).toContain("tasks");
  });
});

describe("focused thread Tasks palette opener", () => {
  it("opens Tasks only while the same (environmentId, threadId) remains focused", () => {
    const threadA = {
      environmentId: EnvironmentId.make("env-a"),
      threadId: ThreadId.make("thread-a"),
    };
    const threadB = {
      environmentId: EnvironmentId.make("env-a"),
      threadId: ThreadId.make("thread-b"),
    };
    const openA = vi.fn();
    const openB = vi.fn();

    expect(hasFocusedThreadTasksOpener(threadA)).toBe(false);
    expect(openFocusedThreadTasks(threadA)).toBe(false);

    const disposeA = registerFocusedThreadTasksOpener(threadA, openA);
    expect(hasFocusedThreadTasksOpener(threadA)).toBe(true);
    expect(hasFocusedThreadTasksOpener(threadB)).toBe(false);
    expect(openFocusedThreadTasks(threadB)).toBe(false);
    expect(openFocusedThreadTasks(threadA)).toBe(true);
    expect(openA).toHaveBeenCalledTimes(1);

    // Switching focus to thread B prevents a late thread-A invocation from firing.
    const disposeB = registerFocusedThreadTasksOpener(threadB, openB);
    expect(openFocusedThreadTasks(threadA)).toBe(false);
    expect(openA).toHaveBeenCalledTimes(1);
    expect(openFocusedThreadTasks(threadB)).toBe(true);
    expect(openB).toHaveBeenCalledTimes(1);

    disposeB();
    disposeA();
    expect(hasFocusedThreadTasksOpener(threadA)).toBe(false);
    expect(openFocusedThreadTasks(threadA)).toBe(false);
  });
});
