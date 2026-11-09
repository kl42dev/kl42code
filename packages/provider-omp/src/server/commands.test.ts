import { expect, it } from "@effect/vitest";

import {
  parseOmpDiscoveredCommands,
  parseOmpCompactCommand,
  withOmpBuiltinSlashCommands,
} from "./commands.ts";

it("maps OMP skill scopes and preserves native command hints", () => {
  expect(
    parseOmpDiscoveredCommands({
      commands: [
        {
          name: "skill:global-review",
          description: "Review changes.",
          source: "skill",
          sourceInfo: {
            path: "/home/test/.agents/skills/global-review/SKILL.md",
            scope: "user",
          },
        },
        {
          name: "skill:project-deploy",
          description: "Deploy this project.",
          source: "skill",
          sourceInfo: {
            path: "/workspace/.agents/skills/project-deploy/SKILL.md",
            scope: "project",
          },
        },
        {
          name: "hello",
          description: "Say hello.",
          source: "extension",
          input: { hint: "[name]" },
        },
      ],
    }),
  ).toEqual({
    skills: [
      {
        name: "global-review",
        description: "Review changes.",
        path: "/home/test/.agents/skills/global-review/SKILL.md",
        scope: "user",
        enabled: true,
      },
      {
        name: "project-deploy",
        description: "Deploy this project.",
        path: "/workspace/.agents/skills/project-deploy/SKILL.md",
        scope: "project",
        enabled: true,
      },
    ],
    slashCommands: [{ name: "hello", description: "Say hello.", input: { hint: "[name]" } }],
  });
});

it.each([
  "soft",
  "remote",
  "snapcompact",
  "soft retain goals",
  "remote retain goals",
  "snapcompact retain goals",
])("leaves native compact mode %s to the native command dispatcher", (mode) => {
  expect(parseOmpCompactCommand(`/compact ${mode}`)).toBeNull();
});
it("retains custom compaction instructions and the native advertised mode hints", () => {
  expect(parseOmpCompactCommand("/compact")).toEqual({});
  expect(parseOmpCompactCommand("/compact retain goals")).toEqual({
    customInstructions: "retain goals",
  });
  const commands = [{ name: "compact", input: { hint: "soft|remote|snapcompact" } }];
  expect(withOmpBuiltinSlashCommands(commands)).toEqual(commands);
  expect(withOmpBuiltinSlashCommands(commands, true).map((command) => command.name)).toEqual([
    "compact",
    "plan-review",
  ]);
  const native = [...commands, { name: "plan-review", description: "Native review" }];
  expect(withOmpBuiltinSlashCommands(native, true)).toEqual(native);
});
