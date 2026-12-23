import { describe, expect, it } from "vite-plus/test";

import { filterSettingsSections } from "./settings-search";

const SECTIONS = [
  { rows: [{ id: "usage", label: "Usage" }] },
  {
    title: "Connections",
    rows: [
      { id: "account", label: "T3 Account" },
      { id: "SettingsEnvironments", label: "Environments" },
      { id: "SettingsWsConnect", label: "WS Connect" },
      { id: "SettingsSkills", label: "Skills" },
    ],
  },
  {
    title: "Interface",
    rows: [
      { id: "SettingsAppearance", label: "Appearance" },
      { id: "SettingsKeyboard", label: "Keyboard" },
      { id: "SettingsVoice", label: "Voice" },
    ],
  },
  {
    title: "Server settings",
    rows: [
      { id: "SettingsProviderAccounts", label: "Provider accounts" },
      { id: "SettingsEnvironmentSourceControl", label: "Source control & issues" },
    ],
  },
  {
    title: "Behavior",
    rows: [{ id: "SettingsThreads", label: "Threads" }],
  },
];

function visible(query: string) {
  return filterSettingsSections(SECTIONS, query).map((section) => [
    section.title ?? null,
    section.rows.map((row) => row.label),
  ]);
}

describe("filterSettingsSections", () => {
  it.each([
    {
      query: "",
      expected: SECTIONS.map((section) => [
        section.title ?? null,
        section.rows.map((row) => row.label),
      ]),
    },
    { query: "   ", expected: visible("") },
    { query: "appear", expected: [["Interface", ["Appearance"]]] },
    { query: "KEYBOARD", expected: [["Interface", ["Keyboard"]]] },
    { query: "dark mode", expected: [["Interface", ["Appearance"]]] },
    { query: "microphone", expected: [["Interface", ["Voice"]]] },
    { query: "agent credits", expected: [["Server settings", ["Source control & issues"]]] },
    {
      query: "server settings",
      expected: [["Server settings", ["Provider accounts", "Source control & issues"]]],
    },
    {
      query: "accounts",
      expected: [["Server settings", ["Provider accounts"]]],
    },
    {
      query: "usage",
      expected: [
        [null, ["Usage"]],
        ["Behavior", ["Threads"]],
      ],
    },
    { query: "team hosts", expected: [["Connections", ["WS Connect"]]] },
    { query: "connect registry", expected: [["Connections", ["Skills"]]] },
    { query: "team library", expected: [["Connections", ["Skills"]]] },
    { query: "checkout pin", expected: [["Connections", ["Skills"]]] },
    { query: "package tools", expected: [["Connections", ["Skills"]]] },
    {
      query: "skills",
      expected: [
        ["Connections", ["Skills"]],
        ["Behavior", ["Threads"]],
      ],
    },
    {
      query: "active prompts",
      expected: [
        ["Connections", ["Skills"]],
        ["Behavior", ["Threads"]],
      ],
    },
    { query: "default compaction policy", expected: [["Behavior", ["Threads"]]] },
    { query: "context policy", expected: [["Behavior", ["Threads"]]] },
    { query: "compaction threshold", expected: [["Behavior", ["Threads"]]] },
    { query: "auto-compact", expected: [["Behavior", ["Threads"]]] },
    { query: "zzzz", expected: [] },
  ])("$query", ({ query, expected }) => {
    expect(visible(query)).toEqual(expected);
  });

  it("drops sections that start empty", () => {
    expect(filterSettingsSections([{ rows: [] }, ...SECTIONS], "").length).toBe(SECTIONS.length);
  });

  it("finds Threads when searching for WSurf", () => {
    const sections = [
      { title: "Server settings", rows: [{ id: "SettingsThreads", label: "Threads" }] },
    ];
    expect(filterSettingsSections(sections, "wsurf")).toEqual(sections);
  });
});
