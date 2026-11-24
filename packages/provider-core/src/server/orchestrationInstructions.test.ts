import { assert, describe, it } from "@effect/vitest";

import {
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH,
  T3_CODE_ORCHESTRATION_INSTRUCTIONS,
  t3AcpPromptWithInstructions,
  T3_INSTRUCTION_DRIVERS,
  t3InstructionSections,
  t3OrchestrationPrompt,
  t3OrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";

describe("T3 device instructions", () => {
  it("route device work through device_open and give Claude the line that loads the tools", () => {
    for (const intent of ["`device_list`", "`device_open`", "`agent-device`", "ssh", "`hostId`"]) {
      assert.include(T3_CODE_DEVICE_TOOL_INSTRUCTIONS, intent);
    }
    assert.notInclude(T3_CODE_DEVICE_TOOL_INSTRUCTIONS, "ToolSearch");
    const loadLine =
      " Load them with ToolSearch `select:mcp__t3-code__device_list,mcp__t3-code__device_open,mcp__t3-code__device_screenshot,mcp__t3-code__device_close`.";
    assert.include(T3_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH, loadLine);
    assert.equal(
      T3_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH.replace(loadLine, ""),
      T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
    );
  });

  it("open the app before the returned command's snapshots, screenshots and input", () => {
    assert.include(
      T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
      "its snapshots, screenshots and input need `open <app>` first,",
    );
  });

  it("keep the failure rule from taking over or closing a session another thread holds", () => {
    // agent-device's DEVICE_IN_USE advice is to rerun with the owner's --session or close it first.
    assert.include(
      T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
      "follow its advice once, but never reuse or close another session; if it still fails,",
    );
  });

  it("reach OpenCode and Cursor only when the session holds device access", () => {
    assert.include(
      t3OrchestrationSystemPrompt(
        t3InstructionSections({
          driver: T3_INSTRUCTION_DRIVERS.opencode,
          hasT3Mcp: true,
          device: true,
        }),
      ),
      T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
    );
    assert.notInclude(
      t3OrchestrationSystemPrompt(
        t3InstructionSections({
          driver: T3_INSTRUCTION_DRIVERS.opencode,
          hasT3Mcp: true,
          device: false,
        }),
      ),
      "## T3 Code devices",
    );
    assert.isUndefined(
      t3OrchestrationSystemPrompt(
        t3InstructionSections({
          driver: T3_INSTRUCTION_DRIVERS.opencode,
          hasT3Mcp: false,
          device: true,
        }),
      ),
    );

    const firstRun = (hasDeviceTools: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        sections: t3InstructionSections({
          driver: T3_INSTRUCTION_DRIVERS.cursor,
          hasT3Mcp: true,
          device: hasDeviceTools,
        }),
        providerInstructionsDelivered: true,
        orchestrationDelivered: false,
        deviceInstructionsDelivered: false,
      });
    assert.include(firstRun(true), T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(firstRun(false), "## T3 Code devices");

    const laterRun = (deviceInstructionsDelivered: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        sections: t3InstructionSections({
          driver: T3_INSTRUCTION_DRIVERS.cursor,
          hasT3Mcp: true,
          device: true,
        }),
        providerInstructionsDelivered: true,
        orchestrationDelivered: true,
        deviceInstructionsDelivered,
      });
    assert.include(laterRun(false), T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(laterRun(false), T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(laterRun(true), "Check the login screen.");

    // A provider's own guidance reaches a conversation that already had the rest.
    const providerRun = (providerInstructionsDelivered: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        sections: t3InstructionSections({ driver: T3_INSTRUCTION_DRIVERS.cursor, hasT3Mcp: true }),
        orchestrationDelivered: true,
        deviceInstructionsDelivered: false,
        providerInstructionsDelivered,
      });
    assert.include(providerRun(false), "call `t3_background_wait`");
    assert.notInclude(providerRun(false), T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(providerRun(true), "Check the login screen.");
  });

  it("reach ACP agents again when device access changes mid-thread", () => {
    const state = {
      interactionMode: "default",
      hasT3Mcp: true,
      hasBrowserTools: true,
      hasDeviceTools: false,
    } as const;
    const withDevices = t3AcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...state, hasDeviceTools: true },
      previousState: state,
    });
    assert.include(withDevices, T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.equal(
      t3AcpPromptWithInstructions({ prompt: "Again.", state, previousState: state }),
      "Again.",
    );
    assert.notInclude(t3AcpPromptWithInstructions({ prompt: "Hi.", state }), "## T3 Code devices");

    const pinned = { ...state, activePrompts: "<t3_active_prompts>Pinned</t3_active_prompts>" };
    assert.include(
      t3AcpPromptWithInstructions({ prompt: "Go.", state: pinned, previousState: state }),
      "<t3_active_prompts>Pinned</t3_active_prompts>",
    );
    assert.equal(
      t3AcpPromptWithInstructions({ prompt: "Go.", state: pinned, previousState: pinned }),
      "Go.",
    );
  });
});

it("refreshes ACP prompt instructions when browser access changes mid-thread", () => {
  const prompt = "Check the login screen.";
  const browserOff = {
    interactionMode: "default",
    hasT3Mcp: true,
    hasBrowserTools: false,
    hasDeviceTools: true,
  } as const;
  const browserOn = { ...browserOff, hasBrowserTools: true };
  const withoutBrowser = t3AcpPromptWithInstructions({ prompt, state: browserOff });
  const withBrowser = t3AcpPromptWithInstructions({ prompt, state: browserOn });
  const browserInstructions = t3InstructionSections({
    driver: T3_INSTRUCTION_DRIVERS.acpRegistry,
    hasT3Mcp: true,
    browser: true,
  }).find(({ id }) => id === "browser")!.text;

  assert.notInclude(withoutBrowser, "## T3 Code browser");
  assert.include(withBrowser, browserInstructions);
  assert.equal(
    withBrowser,
    withoutBrowser.replace(
      "\n\n## T3 Code devices\n",
      `\n\n${browserInstructions}\n\n## T3 Code devices\n`,
    ),
  );
  assert.equal(
    t3AcpPromptWithInstructions({ prompt, state: browserOn, previousState: browserOff }),
    withBrowser,
  );
  assert.equal(
    t3AcpPromptWithInstructions({ prompt, state: browserOff, previousState: browserOn }),
    withoutBrowser,
  );
  for (const state of [browserOff, browserOn]) {
    assert.equal(t3AcpPromptWithInstructions({ prompt, state, previousState: state }), prompt);
  }
});

it("only names linked environment tools when enabled", () => {
  for (const enabled of [false, true]) {
    const text = t3OrchestrationSystemPrompt(
      t3InstructionSections({
        driver: T3_INSTRUCTION_DRIVERS.opencode,
        hasT3Mcp: true,
        device: false,
        linkedEnvironmentsEnabled: enabled,
      }),
    )!;
    for (const tool of ["t3_environment_links", "t3_environment_link"]) {
      assert.equal(text.includes(tool), enabled);
    }
  }
});
