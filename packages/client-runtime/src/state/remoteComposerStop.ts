import type { ScopedThreadRef } from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { Atom, type AtomRegistry } from "effect/reactivity";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createComposerStopCommands, type ComposerInterruptTurn } from "../operations/commands.ts";
import {
  composerStopRouteKey,
  composerStopWorkInputs,
  deriveComposerStopWork,
  type StopFacts,
  type RouteOptions,
  type ComposerStopWork,
} from "../remoteComposerStop.ts";
import type { RpcSession } from "../rpc/session.ts";
import type { EnvironmentThreadStructure } from "./models.ts";
import { createComposerStopStore, type ComposerStopController } from "./remoteComposerStopStore.ts";
import {
  environmentConnectionAtom,
  selectEnvironmentQueryData,
  type AtomCommandResult,
} from "./runtime.ts";
import type { createServerEnvironmentAtoms } from "./server.ts";

export type {
  ComposerStopSnapshot,
  ComposerStopAction,
  ComposerStopEntry,
  ComposerStopPresentation,
  RouteOptions,
} from "../remoteComposerStop.ts";

export { createComposerStopStore, type ComposerStopController } from "./remoteComposerStopStore.ts";

export function composerStopWorkAtom(quiet: Atom.Atom<EnvironmentThreadStructure | null>) {
  let previous: ReturnType<typeof composerStopWorkInputs> | undefined;
  let work: ComposerStopWork | null = null;
  return Atom.make((get) => {
    const projection = get(quiet)?.projection;
    if (projection === undefined || projection.thread.deletedAt !== null) {
      previous = undefined;
      work = null;
      return null;
    }
    const inputs = composerStopWorkInputs(projection);
    if (!Equal.equals(previous, inputs)) {
      previous = inputs;
      work = deriveComposerStopWork(projection);
    }
    return work;
  });
}

/** @public Bind a scoped Stop controller to the app's atom registry. */
export function createRemoteComposerStop<R, E, Legacy, LegacyError>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | SecureRandom.SecureRandom | R, E>,
  sources: {
    readonly quietThreadAtom: (
      thread: ScopedThreadRef,
    ) => Atom.Atom<EnvironmentThreadStructure | null>;
    readonly server: Pick<
      ReturnType<typeof createServerEnvironmentAtoms>,
      "composerStopCapabilitiesAtom"
    >;
    readonly interruptTurn: ComposerInterruptTurn<Legacy, LegacyError>;
  },
) {
  const commands = createComposerStopCommands(runtime, sources.interruptTurn);
  type Controller = ComposerStopController<AtomCommandResult<Legacy, LegacyError>>;
  type Route = { readonly model: Controller; readonly controller: Controller };
  const controllers = new WeakMap<AtomRegistry.AtomRegistry, Map<string, Route>>();

  return (registry: AtomRegistry.AtomRegistry, thread: ScopedThreadRef, options: RouteOptions) => {
    const { environmentId } = thread;
    const key = composerStopRouteKey(thread, options);
    const routes = controllers.get(registry) ?? new Map<string, Route>();
    const existing = routes.get(key);
    if (existing !== undefined) return existing.controller;
    controllers.set(registry, routes);

    const workAtom = composerStopWorkAtom(sources.quietThreadAtom(thread));
    const connectionAtom = environmentConnectionAtom(runtime, environmentId);
    const permit = commands.permissionAtom(environmentId);
    const facts = Atom.make((get): StopFacts<RpcSession> => {
      if (options.access !== "direct") {
        return {
          connection: null,
          work: null,
          canOperate: false,
          guarded: false,
          threadStop: false,
        };
      }
      const live = selectEnvironmentQueryData(get(connectionAtom));
      const session = live?.[0].phase === "connected" ? Option.getOrNull(live[1]) : null;
      const config = get(sources.server.composerStopCapabilitiesAtom(environmentId));
      const connected = session !== null && config?.session === session;
      return {
        connection: connected ? session : null,
        work: get(workAtom),
        canOperate: get(permit),
        guarded: connected && config.capabilities.remoteComposerStopReadV1 === true,
        threadStop: connected && config.capabilities.threadStop === true,
      };
    });
    const model = createComposerStopStore(
      thread,
      options,
      {
        read: () => registry.get(facts),
        subscribe: (changed) => registry.subscribe(facts, changed),
        ...commands.bind(registry, thread),
      },
      () => routes.delete(key),
    );
    // A remount can resubscribe a released handle while a new binder owns the route.
    const active = () => routes.get(key)?.model ?? model;
    const controller: Controller = {
      getSnapshot: () => active().getSnapshot(),
      subscribe: (listener) => {
        if (!routes.has(key)) routes.set(key, { model, controller });
        return active().subscribe(listener);
      },
      dismiss: () => active().dismiss(),
      press: () => active().press(),
    };
    routes.set(key, { model, controller });
    return controller;
  };
}
