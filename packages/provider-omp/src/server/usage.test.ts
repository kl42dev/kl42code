import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { ProviderInstanceId } from "@t3tools/contracts";
import { OmpSettings } from "../settings.ts";
import { ompUsageFormat, ompUsageReader, resolveOmpSessionsDir } from "./usage.ts";

const decodeOmpSettings = Schema.decodeUnknownSync(OmpSettings);

it("counts model calls OMP journals outside the transcript, such as title generation", () => {
  const state = { sessionId: "" };
  ompUsageFormat.parseLine(JSON.stringify({ type: "session", id: "session-1" }), state);
  const [record] = ompUsageFormat.parseLine(
    JSON.stringify({
      type: "model_usage",
      id: "a1b2c3d4",
      timestamp: "2026-11-09T10:00:00.000Z",
      purpose: "title",
      role: "smol",
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-haiku-4-5",
      usage: { input: 120, output: 8, cacheRead: 0, cacheWrite: 0, cost: { total: 0.0002 } },
      stopReason: "stop",
    }),
    state,
  );
  expect(record).toMatchObject({
    model: "anthropic/claude-haiku-4-5",
    sessionId: "session-1",
    totals: { uncachedInputTokens: 120, outputTokens: 8 },
    reportedCostUsd: 0.0002,
  });
});

it.effect("resolves profile roots, explicit session overrides and existing XDG data roots", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    const env = { HOME: home, OMP_PROFILE: "personal", PI_CODING_AGENT_DIR: "/ignored-agent" };
    expect(resolveOmpSessionsDir(env, home, path, "--profile work")).toBe(
      path.join(home, ".omp/profiles/work/agent/sessions"),
    );
    expect(resolveOmpSessionsDir(env, home, path)).toBe(
      path.join(home, ".omp/profiles/personal/agent/sessions"),
    );
    expect(
      resolveOmpSessionsDir({ ...env, PI_CODING_AGENT_SESSION_DIR: "~/explicit" }, home, path),
    ).toBe(path.join(home, "explicit"));
    const dataHome = path.join(home, "data");
    const profileData = path.join(dataHome, "omp/profiles/personal");
    yield* fs.makeDirectory(profileData, { recursive: true });
    expect(resolveOmpSessionsDir({ ...env, XDG_DATA_HOME: dataHome }, home, path)).toBe(
      path.join(profileData, "sessions"),
    );
    expect(resolveOmpSessionsDir({ HOME: home, PI_PROFILE: "legacy" }, home, path)).toBe(
      path.join(home, ".omp/profiles/legacy/agent/sessions"),
    );
    expect(
      resolveOmpSessionsDir(
        { ...env, PI_CODING_AGENT_DIR: path.join(home, "custom") },
        home,
        path,
        "--profile default",
      ),
    ).toBe(path.join(home, "custom/sessions"));
    const directory = path.join(home, "field");
    const scans = yield* ompUsageReader.directories(
      {
        instanceId: ProviderInstanceId.make("omp"),
        config: decodeOmpSettings({ agentDirectory: directory, launchArgs: "--profile default" }),
        environment: env,
        configured: true,
      },
      { awaitRefresh: false },
    );
    expect(scans).toEqual([{ dir: path.join(directory, "sessions") }]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
