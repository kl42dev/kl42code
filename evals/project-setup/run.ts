import * as NodeUtil from "node:util";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ClaudeSettings, ProviderInstanceId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { createModelSelection } from "@t3tools/shared/model";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { ServerConfig } from "../../apps/server/src/config.ts";
import { makeClaudeTextGeneration } from "../../apps/server/src/textGeneration/ClaudeTextGeneration.ts";
import { mergeClaudeProcessEnvironment } from "../../apps/server/src/provider/Drivers/ClaudeHome.ts";
import { makeOmpTextGeneration } from "../../packages/provider-omp/src/server/textGeneration.ts";
import { projectSetupPrompt } from "../../apps/server/src/project/projectSetupPrompt.ts";
import { TEXT_GENERATOR_DRIVERS } from "../../apps/server/src/textGeneration/textGeneratorDrivers.ts";
import { cases } from "./cases.ts";
import { gradeProjectSetup } from "./grade.ts";

class EvalConfigurationError extends Schema.TaggedError<EvalConfigurationError>()(
  "EvalConfigurationError",
  { message: Schema.String },
) {}

const { values } = NodeUtil.parseArgs({
  options: {
    out: { type: "string" },
    model: { type: "string" },
    provider: { type: "string" },
    binary: { type: "string" },
    baseline: { type: "string" },
    case: { type: "string" },
    samples: { type: "string", default: "3" },
  },
});
const { out, model, provider } = values;
const samples = Number(values.samples);
const fixtures = cases.filter((fixture) => !values.case || fixture.id === values.case);
if (
  !out ||
  !model ||
  (provider !== "openai" &&
    provider !== "anthropic" &&
    provider !== "claude" &&
    provider !== "omp") ||
  !fixtures.length ||
  !Number.isSafeInteger(samples) ||
  samples < 1
)
  throw new Error(
    "Use --out <directory> --provider <claude|omp|openai|anthropic> --model <id> [--binary <path>] [--case <id>] [--samples <count>] [--baseline <results.json>].",
  );
const decodeBaseline = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      model: Schema.String,
      provider: Schema.String,
      rows: Schema.Array(
        Schema.Struct({ id: Schema.String, sample: Schema.Number, passed: Schema.Boolean }),
      ),
    }),
  ),
);
const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);
const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

await Effect.runPromise(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseline = values.baseline
      ? yield* fs.readFileString(values.baseline).pipe(Effect.flatMap(decodeBaseline))
      : undefined;
    if (baseline && (baseline.model !== model || baseline.provider !== provider))
      throw new EvalConfigurationError({
        message: "Baseline must use the same provider and model.",
      });
    const generate = yield* Effect.gen(function* () {
      if (provider === "claude" || provider === "omp") {
        const environment = yield* HostProcess.Environment;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-setup-eval-" });
        const modelSelection = createModelSelection(ProviderInstanceId.make(provider), model);
        const claudeSettings = decodeClaudeSettings({
          binaryPath: values.binary ?? "claude",
        });
        const generator =
          provider === "claude"
            ? yield* makeClaudeTextGeneration(
                claudeSettings,
                yield* mergeClaudeProcessEnvironment(claudeSettings, undefined, environment),
              )
            : yield* makeOmpTextGeneration(
                {
                  enabled: true,
                  binaryPath: values.binary ?? "omp",
                  launchArgs: "",
                  customModels: [],
                },
                environment,
              );
        return (prompt: string) =>
          generator
            .generateProjectSetup({ cwd, prompt, modelSelection })
            .pipe(Effect.flatMap(encode));
      }
      const keyName = provider === "openai" ? "OPENAI_API_KEY" : "ANTHROPIC_API_KEY";
      const apiKey = yield* Config.Redacted(keyName).pipe(
        Effect.mapError(
          () =>
            new EvalConfigurationError({
              message: `Missing ${keyName}. Use --provider claude or omp for existing CLI login, or configure the API credential; no model was called.`,
            }),
        ),
      );
      const driver =
        TEXT_GENERATOR_DRIVERS[provider === "openai" ? "openaiCompatible" : "anthropic"];
      const connection = {
        baseUrl:
          provider === "openai" ? "https://api.openai.com/v1" : "https://api.anthropic.com/v1",
        apiKey: Redacted.value(apiKey),
        label: provider,
      };
      return (prompt: string) => driver.generate(connection, model, prompt);
    });
    const rows: Array<{
      id: string;
      source: string;
      sample: number;
      text: string;
      passed: boolean;
      reasons: string[];
      baselinePassed: boolean | undefined;
    }> = [];
    for (const fixture of fixtures) {
      for (let sample = 1; sample <= samples; sample++) {
        const previous = baseline?.rows.find(
          (row) => row.id === fixture.id && row.sample === sample,
        );
        if (baseline && !previous)
          throw new EvalConfigurationError({
            message: `Missing baseline for ${fixture.id} sample ${sample}.`,
          });
        const prompt = projectSetupPrompt(fixture.inventory);
        const text = yield* generate(prompt);
        rows.push({
          id: fixture.id,
          source: fixture.source,
          sample,
          text,
          ...gradeProjectSetup(text),
          baselinePassed: previous?.passed,
        });
      }
    }
    const failedCases = fixtures
      .filter(
        (fixture) =>
          rows.filter((row) => row.id === fixture.id && !row.passed).length >= samples / 2,
      )
      .map((fixture) => fixture.id);
    const report = {
      provider,
      model,
      samples,
      rows,
      failedCases,
      cost: null,
      costNote: "The production text generator driver does not expose token usage or billed cost.",
    };
    yield* fs.makeDirectory(out, { recursive: true });
    yield* fs.writeFileString(path.join(out, "results.json"), yield* encode(report));
    yield* fs.writeFileString(
      path.join(out, "summary.md"),
      `Provider: ${provider}\nModel: ${model}\nPassed samples: ${rows.filter((row) => row.passed).length}/${rows.length}\nFailed cases: ${failedCases.join(", ") || "none"}\nCost: unavailable (driver does not expose usage).\nBaseline: ${values.baseline ?? "none; this establishes a baseline, not proof of improvement"}\n`,
    );
    yield* Effect.log(
      `${rows.filter((row) => row.passed).length}/${rows.length} samples passed; results in ${out}`,
    );
  }).pipe(
    Effect.provide([
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-project-setup-eval-state-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
      FetchHttpClient.layer,
    ]),
    Effect.scoped,
  ),
);
