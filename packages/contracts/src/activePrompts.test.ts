import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import pins from "./__fixtures__/skillsS1Pins.json" with { type: "json" };
import {
  activePromptManagedSkillKind,
  GetProjectHarnessPinsInput,
  ProjectHarnessPinsError,
  ProjectHarnessPinsView,
  SetProjectHarnessPinsInput,
  SetProjectHarnessPinsResult,
  type EffectiveActivePromptSkills,
  type EffectiveActivePromptSkillsInput,
  resolveEffectiveActivePromptSkills,
} from "./activePrompts.ts";

const decodePinsView = Schema.decodeUnknownSync(ProjectHarnessPinsView);
const encodePinsView = Schema.encodeSync(ProjectHarnessPinsView);

describe("Project harness pin wire format", () => {
  it("round-trips paged reads, writes and typed errors", () => {
    const decodeRead = Schema.decodeUnknownSync(GetProjectHarnessPinsInput);
    const encodeRead = Schema.encodeSync(GetProjectHarnessPinsInput);
    for (const input of [pins.read, pins.laterDrivers]) {
      expect(encodeRead(decodeRead(input))).toEqual(input);
    }
    expect(encodePinsView(decodePinsView(pins.lockedPage))).toEqual(pins.lockedPage);
    const decodeWrite = Schema.decodeUnknownSync(SetProjectHarnessPinsInput);
    const encodeWrite = Schema.encodeSync(SetProjectHarnessPinsInput);
    for (const input of [pins.add, pins.explicitOff, pins.reset]) {
      expect(encodeWrite(decodeWrite(input))).toEqual(input);
    }
    const decodeResult = Schema.decodeUnknownSync(SetProjectHarnessPinsResult);
    const encodeResult = Schema.encodeSync(SetProjectHarnessPinsResult);
    for (const result of [pins.written, pins.cleared, pins.lockedValue]) {
      expect(encodeResult(decodeResult(result))).toEqual(result);
    }
    const decodeError = Schema.decodeUnknownSync(ProjectHarnessPinsError);
    const encodeError = Schema.encodeSync(ProjectHarnessPinsError);
    for (const error of pins.errors) {
      expect(encodeError(decodeError(error))).toEqual(error);
    }
  });

  it("normalizes compare-and-set lists while retaining their order, case and duplicates", () => {
    const decode = Schema.decodeUnknownSync(SetProjectHarnessPinsInput);
    expect(
      decode({
        ...pins.add,
        driver: "retired_Harness",
        skillNames: [" Review ", "review", "Review"],
        expectedOverride: [" Older ", "review"],
      }),
    ).toEqual({
      ...pins.add,
      driver: "retired_Harness",
      skillNames: ["Review", "review", "Review"],
      expectedOverride: ["Older", "review"],
    });
    expect(() => decode({ ...pins.add, skillNames: [" "] })).toThrow();
    expect(() => decode({ ...pins.add, expectedOverride: Array(17).fill("review") })).toThrow();
  });
});

describe("resolveEffectiveActivePromptSkills", () => {
  const environment = ["environment"];
  const project = ["project"];
  const driver = ["driver"];
  const thread = ["thread"];
  it.each<{
    input: EffectiveActivePromptSkillsInput;
    source: EffectiveActivePromptSkills["source"];
    configured: readonly string[];
    effective: readonly string[];
  }>([
    {
      input: { enabled: true, environment, projectFile: [] },
      source: "project",
      configured: [],
      effective: [],
    },
    {
      input: { enabled: true, environment, projectFile: thread, project },
      source: "project",
      configured: project,
      effective: project,
    },
    { input: { enabled: true }, source: "none", configured: [], effective: [] },
    {
      input: { enabled: true, environment },
      source: "environment",
      configured: environment,
      effective: environment,
    },
    {
      input: { enabled: true, environment, project },
      source: "project",
      configured: project,
      effective: project,
    },
    {
      input: { enabled: true, environment, project, driver },
      source: "driver",
      configured: driver,
      effective: driver,
    },
    {
      input: { enabled: true, environment, project, driver, thread },
      source: "thread",
      configured: thread,
      effective: thread,
    },
    {
      input: { enabled: true, environment, project, driver: [] },
      source: "driver",
      configured: [],
      effective: [],
    },
    {
      input: { enabled: true, driver, thread: [] },
      source: "thread",
      configured: [],
      effective: [],
    },
    {
      input: { enabled: false, environment, project, driver },
      source: "driver",
      configured: driver,
      effective: [],
    },
  ])(
    "resolves the $source configuration from $input",
    ({ input, source, configured, effective }) => {
      expect(resolveEffectiveActivePromptSkills(input)).toEqual({ source, configured, effective });
    },
  );
});

describe("activePromptManagedSkillKind", () => {
  it("maps admin, managed, account-synced and trash scopes to legacy builtIn", () => {
    for (const scope of ["system", "bundled", "admin", "managed", "account-synced", "trash"]) {
      expect(activePromptManagedSkillKind({ scope })).toBe("builtIn");
    }
    expect(activePromptManagedSkillKind({ scope: "plugin" })).toBe("plugin");
    expect(activePromptManagedSkillKind({ scope: "user" })).toBeUndefined();
  });
});
