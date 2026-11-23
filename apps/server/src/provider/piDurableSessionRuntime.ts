import { resolveProviderInstanceEnabled, type ModelSelection } from "@t3tools/contracts";
import {
  makeProviderFailure,
  makeProviderRetryTurnItem,
} from "@t3tools/provider-core/server/failure";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { ProviderHost } from "@t3tools/provider-core/server/ProviderHost";
import { makeSubagentChildThread } from "@t3tools/provider-core/server/subagentProjection";
import {
  HostError,
  isHostError,
  isPiDurableDriver,
  makePiDurableSessionRuntime,
} from "@t3tools/provider-pi-durable/server";
import { SecretResolver } from "@t3tools/secret-provider-core/server/SecretResolver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as PiDurableHostLifecycle from "./PiDurableHostLifecycle.ts";
import { preparePiDurableAttachments, stagePiDurableToolImage } from "./piDurableAttachments.ts";
import {
  preparePiDurableBinding,
  updatePiDurableExecutionPolicy,
  withPiDurableModelConfig,
} from "./piDurableInstanceModelConfig.ts";
import { stagePiDurableInstructions } from "./piDurableInstructions.ts";
import { readRepositoryInstructions } from "../project/readRepositoryInstructions.ts";

function resolveModel({ model }: ModelSelection) {
  const split = model.indexOf("/");
  if (split <= 0 || split === model.length - 1) return undefined;
  return { provider: model.slice(0, split), modelId: model.slice(split + 1) };
}

/** @public */
export const makePiDurableCodingSessionRuntime = Effect.fn("PiDurableCoding.openSession")(
  function* (
    input: ProviderAdapter.ProviderAdapterV2OpenSessionInput,
    options: {
      readonly staged: Parameters<
        PiDurableHostLifecycle.PiDurableHostLifecycle["Service"]["connectNative"]
      >[0]["staged"];
      readonly enabled: boolean;
    },
  ) {
    const lifecycle = yield* PiDurableHostLifecycle.PiDurableHostLifecycle;
    const { resolveAttachmentPath, settings } = yield* ProviderHost;
    const random = yield* SecureRandom.SecureRandom;
    const context = (yield* Effect.context<
      ProviderHost | SecretResolver | FileSystem.FileSystem | Path.Path
    >()).pipe(
      Context.pick(
        ProviderHost,
        SecretResolver,
        FileSystem.FileSystem,
        Path.Path,
        HostProcess.Environment,
        HostProcess.HomeDirectory,
        HostProcess.Username,
      ),
    );
    const { instanceId } = input.modelSelection;
    return yield* makePiDurableSessionRuntime(input, {
      core: ProviderAdapter,
      projection: {
        derive,
        makeProviderFailure,
        makeProviderRetryTurnItem,
        makeSubagentChildThread,
      },
      instanceId,
      peer: (expectedEpoch) =>
        expectedEpoch !== undefined
          ? lifecycle.connectNative({
              instanceId,
              enabled: options.enabled,
              staged: options.staged,
              expectedEpoch,
            })
          : settings
              .withSnapshot((snapshot) => {
                const instance = snapshot.providerInstances[instanceId];
                if (
                  instance === undefined ||
                  !isPiDurableDriver(instance.driver) ||
                  !resolveProviderInstanceEnabled(instance)
                ) {
                  return Effect.fail(new HostError({ code: "stopping" }));
                }
                return lifecycle.connectNative({
                  instanceId,
                  enabled: options.enabled,
                  staged: options.staged,
                });
              })
              .pipe(
                Effect.mapError((cause) =>
                  isHostError(cause) ? cause : new HostError({ code: "unreachable" }),
                ),
              ),
      resolveModel,
      coding: {
        updatePolicy: updatePiDurableExecutionPolicy,
        prepareBinding: (peer, policy) =>
          preparePiDurableBinding(peer, policy).pipe(Effect.provideContext(context)),
        withModelConfig: (peer, policy, use) =>
          withPiDurableModelConfig(peer, policy, use).pipe(Effect.provideContext(context)),
        prepareAttachments: (message) =>
          preparePiDurableAttachments(message).pipe(Effect.provideContext(context)),
        stageInstructions: Effect.fn("PiDurableCoding.stageInstructions")(
          function* (peer, binding, turn, cwd) {
            const revision = yield* random.uuidV4();
            const projectRules = yield* readRepositoryInstructions(cwd, "AGENTS.md").pipe(
              Effect.provideContext(context),
            );
            return yield* stagePiDurableInstructions(peer, binding, revision, {
              cwd,
              date: DateTime.formatIsoDateUtc(yield* DateTime.now),
              policy: turn.runtimePolicy,
              model: turn.modelSelection.model,
              ...(turn.appContext === undefined ? {} : { appContext: turn.appContext }),
              ...(turn.activePrompts === undefined ? {} : { activePrompts: turn.activePrompts }),
              ...(projectRules === "" ? {} : { projectRules }),
            });
          },
        ),
        stageToolImage: (peer, image) =>
          stagePiDurableToolImage(peer, image, resolveAttachmentPath),
      },
    });
  },
);
