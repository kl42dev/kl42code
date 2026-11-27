import type { ProviderOptionSelection } from "@t3tools/contracts";
import { appAtomRegistry } from "./atom-registry";
import {
  chatModelOptionMemoryAtom,
  modelOptionMemoryAtom,
  schedulePersistComposerState,
  type ModelOptionMemoryState,
} from "./use-composer-drafts";

export type ModelOptionMemoryScope = "code" | "chat";

function atomForScope(scope: ModelOptionMemoryScope) {
  return scope === "chat" ? chatModelOptionMemoryAtom : modelOptionMemoryAtom;
}

function recordModelOptionsInState(
  state: ModelOptionMemoryState,
  instanceId: string,
  model: string,
  options: ReadonlyArray<ProviderOptionSelection>,
): ModelOptionMemoryState {
  if (options.length === 0) {
    return state;
  }
  return {
    ...state,
    [instanceId]: {
      ...state[instanceId],
      [model]: options,
    },
  };
}

function lookupModelOptionsInState(
  state: ModelOptionMemoryState,
  instanceId: string,
  model: string,
): ReadonlyArray<ProviderOptionSelection> | undefined {
  return state[instanceId]?.[model];
}

export function rememberModelOptions(
  instanceId: string,
  model: string,
  options: ReadonlyArray<ProviderOptionSelection>,
  scope: ModelOptionMemoryScope = "code",
): void {
  if (options.length === 0) {
    return;
  }
  const atom = atomForScope(scope);
  const current = appAtomRegistry.get(atom);
  const next = recordModelOptionsInState(current, String(instanceId), model, options);
  if (next !== current) {
    appAtomRegistry.set(atom, next);
    schedulePersistComposerState();
  }
}

function rememberedModelOptions(
  instanceId: string,
  model: string,
  scope: ModelOptionMemoryScope = "code",
): ReadonlyArray<ProviderOptionSelection> | undefined {
  return lookupModelOptionsInState(
    appAtomRegistry.get(atomForScope(scope)),
    String(instanceId),
    model,
  );
}

export function withRememberedModelOptions<
  T extends {
    readonly instanceId: string;
    readonly model: string;
    readonly options?: ReadonlyArray<ProviderOptionSelection>;
  },
>(selection: T, scope: ModelOptionMemoryScope = "code"): T {
  const remembered = rememberedModelOptions(selection.instanceId, selection.model, scope);
  if (
    remembered === undefined ||
    JSON.stringify(remembered) === JSON.stringify(selection.options ?? [])
  ) {
    return selection;
  }
  return { ...selection, options: remembered };
}
