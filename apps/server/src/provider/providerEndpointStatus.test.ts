import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { claudeEndpointStatus, readCodexEndpointStatus } from "./providerEndpointStatus.ts";

it.each([
  {
    input: { endpointUrl: "https://instance.example.test/api" },
    expected: { source: "instance", hostname: "instance.example.test" },
  },
  {
    input: { homeBaseUrl: "https://user:fixture@home.example.test/api?fixture=value" },
    expected: { source: "harnessHome", hostname: "home.example.test" },
  },
  {
    input: { processBaseUrl: "https://machine.example.test" },
    expected: { source: "machine", hostname: "machine.example.test" },
  },
  {
    input: {
      endpointUrl: "https://instance.example.test",
      managedBaseUrl: "https://policy.example.test",
    },
    expected: {
      source: "machine",
      hostname: "policy.example.test",
      warning: "overriddenByWiderSetting",
    },
  },
  {
    input: {
      processBaseUrl: "https://environment.example.test",
      instanceBaseUrl: true,
      homeBaseUrl: "",
    },
    expected: {
      source: "vendorDefault",
      hostname: "api.anthropic.com",
      warning: "overriddenByWiderSetting",
    },
  },
])(
  "reports Claude's effective endpoint from the known settings layers ($expected.source)",
  ({ input, expected }) => {
    assert.deepEqual(claudeEndpointStatus(input), expected);
  },
);

it.effect("attributes Codex config and launch overrides without opening an app-server", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const homePath = yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-route-" });
    const config = { launchArgs: "" };
    const env = { OPENAI_BASE_URL: "https://environment.example.test" };
    const variables = [{ name: "OPENAI_BASE_URL", value: env.OPENAI_BASE_URL, sensitive: false }];
    assert.deepEqual(yield* readCodexEndpointStatus(config, homePath, env, undefined), {
      hostname: "environment.example.test",
      source: "machine",
    });
    assert.deepEqual(yield* readCodexEndpointStatus(config, homePath, {}, undefined), {
      hostname: "api.openai.com",
      source: "vendorDefault",
    });
    yield* fs.writeFileString(
      path.join(homePath, "config.toml"),
      "model_provider = 'route'\n[model_providers.route]\nbase_url = 'https://user:fixture@home.example.test/api?fixture=value'\n",
    );
    assert.deepEqual(yield* readCodexEndpointStatus(config, homePath, env, variables), {
      hostname: "home.example.test",
      source: "harnessHome",
      warning: "overriddenByWiderSetting",
    });
    assert.deepEqual(
      yield* readCodexEndpointStatus(
        { launchArgs: "-c model_providers.route.base_url=https://launch.example.test" },
        homePath,
        env,
        undefined,
      ),
      { hostname: "launch.example.test", source: "instance" },
    );
    assert.deepEqual(
      yield* readCodexEndpointStatus(
        { ...config, endpointUrl: "https://instance.example.test" },
        homePath,
        { ...env, T3CODE_CODEX_LAUNCH_ARGS: "--ignored" },
        undefined,
      ),
      {
        hostname: "instance.example.test",
        source: "instance",
        instanceEndpoint: { host: "instance.example.test", hasCredential: false },
      },
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);
