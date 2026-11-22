import { normalizeWsConnectUrl } from "@t3tools/shared/relayUrl";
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
  };
}) {
  let loading: Promise<void> | undefined;
  let changing = false;
  const load = () =>
    (loading ??= Promise.resolve()
      .then(input.storage.load)
      .catch(() => ({ override: null, runtimeDefault: null }))
      .then(async ({ override, runtimeDefault }) => {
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
        await input.session.setOrigin(settings.origin);
        input.registry.set(wsConnectAddressAtom, settings);
      }));

  return {
    load,
    async change(
      value: string,
      confirm: (previous: string, next: string | null) => Promise<boolean>,
    ) {
      const current = input.registry.get(wsConnectAddressAtom);
      if (!current || changing) return "failed";
      const raw = value.trim();
      const override = normalizeWsConnectUrl(raw);
      if (override === null && raw !== "") return "invalid";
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
        await input.storage.save(override);
        const cleared = input.session.setOrigin(updated.origin);
        input.registry.set(wsConnectAddressAtom, updated);
        await cleared;
        return "saved";
      } catch {
        return "failed";
      } finally {
        changing = false;
      }
    },
  };
}
