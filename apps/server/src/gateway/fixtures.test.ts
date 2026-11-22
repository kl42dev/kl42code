import { expect, it } from "@effect/vitest";
import * as CodexSchema from "effect-codex-app-server/schema";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { findGatewayRoute } from "./catalog.ts";
import codexCatalog from "./fixtures/codex-model-catalog.json" with { type: "json" };
import responses from "./fixtures/responses.json" with { type: "json" };

const decodeModelList = Schema.decodeUnknownSync(CodexSchema.V2ModelListResponse);

it("pins the distinct native Codex catalog and app-server model list shapes", () => {
  const route = Result.getOrThrow(findGatewayRoute("glm", "glm-5.3"));
  expect(codexCatalog.models).toEqual([
    expect.objectContaining({
      slug: route.id,
      display_name: route.name,
      context_window: route.contextWindow,
      input_modalities: ["text"],
      supported_in_api: true,
      prefer_websockets: false,
      supports_reasoning_effort_updates: false,
    }),
  ]);
  expect(codexCatalog).not.toHaveProperty("data");

  const list = decodeModelList(responses.modelList);
  expect(list.data).toEqual([
    expect.objectContaining({
      id: route.id,
      model: route.id,
      isDefault: route.isDefault,
      hidden: false,
      inputModalities: ["text"],
    }),
  ]);
});
