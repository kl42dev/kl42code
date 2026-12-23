import * as NodeUtil from "node:util";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { TEXT_GENERATOR_DRIVERS } from "../../apps/server/src/textGeneration/textGeneratorDrivers.ts";
import { buildTriageEvalPrompt, cases } from "./cases.ts";
import { gradeTriageResponse } from "./grade.ts";

class EvalConfigurationError extends Schema.TaggedError<EvalConfigurationError>()(
  "EvalConfigurationError",
  { message: Schema.String },
) {}

const { values } = NodeUtil.parseArgs({
  options: {
    out: { type: "string" },
    model: { type: "string" },
    provider: { type: "string" },
    baseline: { type: "string" },
    case: { type: "string" },
    samples: { type: "string", default: "3" },
  },
});
const { out, model, provider } = values;
const samples = Number(values.samples);
const requestedCases = values.case
  ? values.case
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean)
  : undefined;
const fixtures = cases.filter(
  (fixture) => requestedCases === undefined || requestedCases.includes(fixture.id),
);
if (
  !out ||
  !model ||
  (provider !== "openai" && provider !== "anthropic") ||
  !fixtures.length ||
  !Number.isSafeInteger(samples) ||
  samples < 1
) {
  throw new Error(
    "Use --out <directory> --provider <openai|anthropic> --model <id> [--case <ids>] [--samples <count>] [--baseline <results.json>].",
  );
}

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
const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

await Effect.runPromise(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseline = values.baseline
      ? yield* fs.readFileString(values.baseline).pipe(Effect.flatMap(decodeBaseline))
      : undefined;
    if (baseline && (baseline.model !== model || baseline.provider !== provider)) {
      return yield* new EvalConfigurationError({
        message: "Baseline must use the same provider and model.",
      });
    }
    const keyName = provider === "openai" ? "OPENAI_API_KEY" : "ANTHROPIC_API_KEY";
    const apiKey = yield* Config.Redacted(keyName).pipe(
      Effect.mapError(
        () =>
          new EvalConfigurationError({
            message: `Missing ${keyName}. Configure the API key in the repo root .env; no model was called.`,
          }),
      ),
    );
    const driver = TEXT_GENERATOR_DRIVERS[provider === "openai" ? "openaiCompatible" : "anthropic"];
    const connection = {
      baseUrl: provider === "openai" ? "https://api.openai.com/v1" : "https://api.anthropic.com/v1",
      apiKey: Redacted.value(apiKey),
      label: provider,
    };

    const rows: Array<{
      readonly id: string;
      readonly source: string;
      readonly sample: number;
      readonly text: string;
      readonly passed: boolean;
      readonly reasons: ReadonlyArray<string>;
      readonly baselinePassed: boolean | undefined;
    }> = [];
    for (const fixture of fixtures) {
      const prompt = buildTriageEvalPrompt(fixture);
      for (let sample = 1; sample <= samples; sample += 1) {
        const previous = baseline?.rows.find(
          (row) => row.id === fixture.id && row.sample === sample,
        );
        if (baseline && !previous) {
          return yield* new EvalConfigurationError({
            message: `Missing baseline for ${fixture.id} sample ${sample}.`,
          });
        }
        const text = yield* driver.generate(connection, model, prompt);
        rows.push({
          id: fixture.id,
          source: fixture.source,
          sample,
          text,
          ...gradeTriageResponse(fixture.id, text),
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
  }).pipe(Effect.provide([NodeServices.layer, FetchHttpClient.layer]), Effect.scoped),
);
