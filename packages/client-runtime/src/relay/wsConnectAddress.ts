import { normalizeWsConnectUrl, parseWsConnectUrlInput } from "@t3tools/shared/relayUrl";
import { Atom, type AtomRegistry } from "effect/reactivity";

import type { WsConnectSessionController } from "./wsConnectSession.ts";

interface AddressDefaults {
  readonly override: string | null;
  readonly runtimeDefault: string | null;
}

type Fallback = { readonly origin: string; readonly source: "configured" | "build" };

function addressSettings(override: string | null, fallback: Fallback | null) {
  return {
    override,
    fallback,
    origin: override ?? fallback?.origin ?? null,
    source: override === null ? (fallback?.source ?? null) : ("custom" as const),
  };
}

export type WsConnectAddressSettings = ReturnType<typeof addressSettings>;

export const wsConnectAddressAtom = Atom.make<WsConnectAddressSettings | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("ws-connect:address"),
);

export function createWsConnectAddressController(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly session: WsConnectSessionController;
  readonly buildDefault: string | null;
  readonly storage: {
    readonly load: () => Promise<AddressDefaults>;
    readonly save: (override: string | null) => Promise<void>;
    readonly subscribe?: (onChange: (override: string | null) => void) => void;
  };
}) {
  let loading: Promise<void> | undefined;
  let changing = false;
  const apply = (settings: WsConnectAddressSettings) => {
    const cleared = input.session.setOrigin(settings.origin);
    input.registry.set(wsConnectAddressAtom, settings);
    return cleared;
  };
  const syncOverride = (rawOverride: string | null) => {
    const current = input.registry.get(wsConnectAddressAtom);
    const override = normalizeWsConnectUrl(rawOverride ?? "");
    if (current && override !== current.override) {
      void apply(addressSettings(override, current.fallback));
    }
  };
  const load = () =>
    (loading ??= Promise.resolve()
      .then(input.storage.load)
      .catch(() => ({ override: null, runtimeDefault: null }))
      .then(({ override, runtimeDefault }) => {
        const configured = normalizeWsConnectUrl(runtimeDefault ?? "");
        const built = normalizeWsConnectUrl(input.buildDefault ?? "");
        const settings = addressSettings(
          normalizeWsConnectUrl(override ?? ""),
          configured !== null
            ? { origin: configured, source: "configured" }
            : built !== null
              ? { origin: built, source: "build" }
              : null,
        );
        const applied = apply(settings);
        input.storage.subscribe?.(syncOverride);
        return applied;
      }));

  return {
    load,
    async change(
      value: string,
      confirm: (previous: string, next: string | null) => Promise<boolean>,
    ) {
      const current = input.registry.get(wsConnectAddressAtom);
      if (!current || changing) return "failed";
      const override = parseWsConnectUrlInput(value);
      if (override === undefined) return "invalid";
      if (override === current.override) return "saved";
      const updated = addressSettings(override, current.fallback);
      changing = true;
      try {
        if (
          current.origin !== null &&
          current.origin !== updated.origin &&
          !(await confirm(current.origin, updated.origin))
        ) {
          return "cancelled";
        }
        if (input.registry.get(wsConnectAddressAtom) !== current) return "cancelled";
        await input.storage.save(override);
        await apply(updated);
        return "saved";
      } catch {
        return "failed";
      } finally {
        changing = false;
      }
    },
  };
}
