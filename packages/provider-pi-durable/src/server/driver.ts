import {
  TextGenerationError,
  type ManagedProviderHostReason,
  type ServerProvider,
} from "@t3tools/contracts";
import type { PiDurableModelCatalog } from "@t3tools/contracts/piDurableHost";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { UNKNOWN_CONTEXT_FILES_DECLARATION } from "@t3tools/provider-core/server/contextFiles";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderDriverCreateInput,
} from "@t3tools/provider-core/server/driver";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { PiDurableSettings } from "../settings.ts";
import { piDurableCapabilities } from "./adapter.ts";
import { PI_DURABLE_DRIVER } from "./nativeIds.ts";
import { emptyManagedHost } from "./status.ts";

const decodeSettings = Schema.decodeSync(PiDurableSettings);
const unsupportedTextGeneration = () =>
  Effect.fail(
    new TextGenerationError({
      operation: "generate",
      detail: "Pi Durable does not provide application text generation.",
    }),
  );

type Availability = {
  readonly version: string;
  readonly models: PiDurableModelCatalog;
  readonly openSession: ProviderAdapter.ProviderAdapterV2["Service"]["openSession"];
};

export function makePiDurableDriver<R>(
  resolve: (
    input: ProviderDriverCreateInput<PiDurableSettings>,
  ) => Effect.Effect<Availability | ManagedProviderHostReason, never, R>,
): ProviderDriver<PiDurableSettings, R | ProviderHost.ProviderHost> {
  return {
    driverKind: PI_DURABLE_DRIVER,
    metadata: {
      displayName: "Pi Durable",
      supportsMultipleInstances: true,
      hasDefaultInstance: false,
    },
    contextFiles: UNKNOWN_CONTEXT_FILES_DECLARATION,
    configSchema: PiDurableSettings,
    defaultConfig: () => decodeSettings({}),
    getStaticCapabilities: () =>
      ProviderAdapter.makeStaticProviderCapabilities(piDurableCapabilities, {}),
    create: Effect.fn("PiDurableDriver.create")(function* (input) {
      const { instanceId, displayName, accentColor } = input;
      const continuationIdentity = defaultProviderContinuationIdentity({
        driverKind: PI_DURABLE_DRIVER,
        instanceId,
      });
      const context = yield* Effect.context<R>();
      const check = resolve(input).pipe(Effect.provideContext(context));
      let current = yield* check;
      const buildSnapshot = Effect.fn("PiDurableDriver.buildSnapshot")(function* () {
        const checkedAt = DateTime.formatIso(yield* DateTime.now);
        const base = {
          instanceId,
          driver: PI_DURABLE_DRIVER,
          displayName: displayName ?? "Pi Durable",
          ...(accentColor === undefined ? {} : { accentColor }),
          continuation: { groupKey: continuationIdentity.continuationKey },
          checkedAt,
          showInteractionModeToggle: false,
          supportedRuntimeModes: ["full-access"],
          supportsTextGeneration: false,
          supportsConversationRollback: false,
          slashCommands: [],
          skills: [],
        } satisfies Partial<ServerProvider>;
        if (typeof current === "string") {
          return {
            ...base,
            enabled: false,
            installed: false,
            version: null,
            status: current === "instance-disabled" ? "disabled" : "error",
            auth: { status: current === "credential-unavailable" ? "unauthenticated" : "unknown" },
            availability: "unavailable",
            managedHost: emptyManagedHost(current),
            models: [],
          } satisfies ServerProvider;
        }
        return {
          ...base,
          enabled: true,
          installed: true,
          version: current.version,
          status: "ready",
          auth: { status: "authenticated" },
          models: current.models.map(
            ({ slug, name, isCustom, images, thinking, contextWindow }, index) => ({
              slug,
              name,
              isCustom,
              isDefault: index === 0,
              supportsTextGeneration: false,
              capabilities: { supportsImages: images, contextWindow, thinkingLevels: thinking },
            }),
          ),
          managedHost: emptyManagedHost(),
        } satisfies ServerProvider;
      });
      const snapshot = yield* makeManagedServerProvider({
        resolveMaintenance: () =>
          Effect.succeed(
            makeManualOnlyProviderMaintenanceCapabilities({
              provider: PI_DURABLE_DRIVER,
              packageName: null,
            }),
          ),
        getSettings: Effect.void,
        streamSettings: Stream.empty,
        haveSettingsChanged: () => false,
        initialSnapshot: () => buildSnapshot(),
        checkProvider: check.pipe(
          Effect.tap((next) =>
            Effect.sync(() => {
              current = next;
            }),
          ),
          Effect.andThen(buildSnapshot()),
        ),
        refreshOnInterval: false,
      }).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderDriverError({
              driver: PI_DURABLE_DRIVER,
              instanceId,
              detail: "Pi Durable status could not be read.",
              cause,
            }),
        ),
      );
      return {
        instanceId,
        driverKind: PI_DURABLE_DRIVER,
        continuationIdentity,
        displayName,
        accentColor,
        enabled: input.enabled,
        snapshot,
        orchestrationAdapter: {
          instanceId,
          driver: PI_DURABLE_DRIVER,
          getCapabilities: () => Effect.succeed(piDurableCapabilities),
          planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
          openSession: Effect.fn("PiDurableDriver.openSession")(function* (open) {
            const available = current;
            if (
              typeof available === "string" ||
              !available.models.some(({ slug }) => slug === open.modelSelection.model)
            ) {
              return yield* new ProviderAdapter.ProviderAdapterOpenSessionError({
                driver: PI_DURABLE_DRIVER,
                providerSessionId: open.providerSessionId,
              });
            }
            return yield* available.openSession(open);
          }),
        },
        textGeneration: {
          generateCommitMessage: unsupportedTextGeneration,
          generatePrContent: unsupportedTextGeneration,
          generateBranchName: unsupportedTextGeneration,
          generateThreadTitle: unsupportedTextGeneration,
          generateReviewGuide: unsupportedTextGeneration,
          generateTranscriptionPostProcessing: unsupportedTextGeneration,
        },
      };
    }),
  };
}
