import { expect, it } from "@effect/vitest";
import * as Result from "effect/Result";

import responses from "./fixtures/responses.json" with { type: "json" };
import { decodeResponsesRequest } from "./responses.ts";

const [firstRound, secondRound] = responses.exchanges;
if (!firstRound || !secondRound) throw new Error("Expected two Responses exchanges");
const requestBody = firstRound.body;
const [prompt, call, result] = secondRound.body.input;
if (!prompt || !call || !result) throw new Error("Expected the tool round trip");

it("translates the pinned Responses history, tool definition and call linkage", () => {
  const decoded = Result.getOrThrow(decodeResponsesRequest(secondRound.body, "glm"));
  expect(decoded.route).toMatchObject({ id: "glm-5.3", wire: "messages" });
  expect(decoded.stream).toBe(true);
  expect(decoded.request).toEqual({
    input: [
      { role: "user", content: [{ type: "text", text: "Request a fixture value." }] },
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            callId: "call_fixture",
            name: "fixture_echo",
            argumentsJson: '{"value":"seed"}',
          },
        ],
      },
      {
        role: "user",
        content: [{ type: "tool-result", callId: "call_fixture", text: "fixture-result-42" }],
      },
    ],
    tools: [
      {
        name: "fixture_echo",
        description: "Return a fixture value.",
        inputSchema: requestBody.tools[0]?.parameters,
        strict: false,
      },
    ],
    parallelToolCalls: false,
    maxOutputTokens: 128,
  });
});

it("preserves text roles, content order, and parallel calls and results", () => {
  const decoded = Result.getOrThrow(
    decodeResponsesRequest(
      {
        ...requestBody,
        instructions: "Fixture instructions.",
        tool_choice: { type: "function", name: "fixture_echo" },
        parallel_tool_calls: true,
        input: [
          { type: "message", role: "developer", content: "Fixture developer text." },
          prompt,
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "Fixture preface.", annotations: [] }],
          },
          call,
          { ...call, id: "fc_fixture_two", call_id: "call_fixture_two", arguments: "{}" },
          { ...result, call_id: "call_fixture_two", output: "second result" },
          result,
        ],
      },
      "glm",
    ),
  );
  expect(decoded.request.toolChoice).toEqual({ name: "fixture_echo" });
  expect(decoded.request.parallelToolCalls).toBe(true);
  expect(decoded.request.input).toEqual([
    { role: "system", content: [{ type: "text", text: "Fixture instructions." }] },
    { role: "developer", content: [{ type: "text", text: "Fixture developer text." }] },
    { role: "user", content: [{ type: "text", text: "Request a fixture value." }] },
    {
      role: "assistant",
      content: [
        { type: "text", text: "Fixture preface." },
        {
          type: "tool-call",
          callId: "call_fixture",
          name: "fixture_echo",
          argumentsJson: '{"value":"seed"}',
        },
        {
          type: "tool-call",
          callId: "call_fixture_two",
          name: "fixture_echo",
          argumentsJson: "{}",
        },
      ],
    },
    {
      role: "user",
      content: [
        { type: "tool-result", callId: "call_fixture_two", text: "second result" },
        { type: "tool-result", callId: "call_fixture", text: "fixture-result-42" },
      ],
    },
  ]);
});

it.each([
  ["stored responses", { store: true }],
  ["response ID lookup", { previous_response_id: "resp_fixture_1" }],
  ["background execution", { background: true }],
  ["reasoning controls", { reasoning: { effort: "high" } }],
  ["reasoning projections", { include: ["reasoning.encrypted_content"] }],
  ["service tier", { service_tier: "priority" }],
  ["prompt caching", { prompt_cache_key: "fixture" }],
  ["requested output schema", { text: { format: { type: "json_schema" } } }],
  ["a user-specified upstream", { base_url: "http://127.0.0.1:1" }],
  ["a hosted tool", { tools: [{ type: "web_search" }] }],
  ["an unknown function field", { tools: [{ ...requestBody.tools[0], cache_control: {} }] }],
  [
    "an image URL",
    { input: [{ ...prompt, content: [{ type: "input_image", image_url: "fixture" }] }] },
  ],
  ["a file reference", { input: [{ type: "item_reference", id: "file_fixture" }] }],
  ["an opaque continuation", { input: [{ type: "reasoning", encrypted_content: "fixture" }] }],
  [
    "binary tool output",
    { input: [prompt, call, { ...result, output: [{ type: "input_file" }] }] },
  ],
  ["an unfinished call in history", { input: [prompt, { ...call, status: "incomplete" }, result] }],
  ["an excessively large output limit", { max_output_tokens: 131_073 }],
] as const)("rejects %s", (_name, overrides) => {
  expect(Result.isFailure(decodeResponsesRequest({ ...requestBody, ...overrides }, "glm"))).toBe(
    true,
  );
});

it.each([
  ["a missing call", [prompt, result]],
  ["a missing result", [prompt, call]],
  ["a result for a different ID", [prompt, call, { ...result, call_id: "call_other" }]],
  ["a repeated call ID", [prompt, call, call, result]],
  ["a repeated result", [prompt, call, result, result]],
  ["a reordered turn", [prompt, call, prompt, result]],
  ["truncated arguments", [prompt, { ...call, arguments: '{"value":' }, result]],
  ["non-object arguments", [prompt, { ...call, arguments: "[]" }, result]],
] as const)("rejects %s without consulting response state", (_name, input) => {
  expect(decodeResponsesRequest({ ...requestBody, input }, "glm")).toEqual(
    Result.fail({ code: "invalid-input" }),
  );
});

it("accepts the selected route's limit and rejects unknown, cross-preset and malformed limits", () => {
  expect(
    Result.getOrThrow(decodeResponsesRequest({ ...requestBody, max_output_tokens: 131_072 }, "glm"))
      .request.maxOutputTokens,
  ).toBe(131_072);
  for (const model of ["kimi-k3.1-pro", "GLM-5.3", "glm", "glm-5.3 "]) {
    expect(decodeResponsesRequest({ ...requestBody, model }, "glm")).toEqual(
      Result.fail({ code: "route-unavailable" }),
    );
  }
  for (const max_output_tokens of [0, -1, 1.5, "128", Infinity]) {
    expect(decodeResponsesRequest({ ...requestBody, max_output_tokens }, "glm")).toEqual(
      Result.fail({ code: "invalid-input" }),
    );
  }
});

it("requires unique function names and only permits choosing a defined function", () => {
  for (const overrides of [
    { tools: [...requestBody.tools, ...requestBody.tools] },
    { tool_choice: { type: "function", name: "unknown_function" } },
    { tools: [], tool_choice: "required" },
  ]) {
    expect(decodeResponsesRequest({ ...requestBody, ...overrides }, "glm")).toEqual(
      Result.fail({ code: "invalid-input" }),
    );
  }
});
