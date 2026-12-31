import type { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import type { ServerUpdateTarget } from "../components/ServerUpdateAction";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { serverEnvironment } from "./server";

export type ServerUpdateAvailability =
  | { readonly status: "checking" | "available" | "unpublished" }
  | { readonly status: "blocked"; readonly reason: string }
  /** `canCheck` is false for a server too old to answer and for a desktop app with its own feed. */
  | { readonly status: "unverified"; readonly canCheck: boolean };

const keyOf = (server: ServerUpdateTarget) =>
  [
    server.environmentId,
    server.selfUpdate,
    server.targetVersion,
    server.targetDatabaseMigration ?? "",
  ].join("\t");

function parseKey(key: string) {
  const [environmentId, selfUpdate, targetVersion, migration] = key.split("\t") as [
    EnvironmentId,
    string,
    string,
    string,
  ];
  return {
    environmentId,
    selfUpdate,
    check: serverEnvironment.serverUpdateCheck({
      environmentId,
      input: {
        targetVersion,
        ...(migration === "" ? {} : { targetDatabaseMigration: Number(migration) }),
      },
    }),
  };
}

const availabilitiesByKeys = Atom.family((keys: string) =>
  Atom.make(
    (get): ReadonlyMap<EnvironmentId, ServerUpdateAvailability> =>
      new Map(
        keys === ""
          ? []
          : keys.split("\n").map((key): [EnvironmentId, ServerUpdateAvailability] => {
              const { environmentId, selfUpdate, check } = parseKey(key);
              const capabilities = get(serverEnvironment.configValueAtom(environmentId))
                ?.environment.capabilities;
              if (
                selfUpdate === "desktop-managed" ||
                capabilities?.serverUpdateReadiness !== true
              ) {
                return [environmentId, { status: "unverified", canCheck: false }];
              }
              const result = get(check);
              if (result.waiting || AsyncResult.isInitial(result)) {
                return [environmentId, { status: "checking" }];
              }
              const { status, reason } = AsyncResult.getOrElse(result, () => ({
                status: "unknown" as const,
                reason: undefined,
              }));
              return [
                environmentId,
                status === "available" || status === "unpublished"
                  ? { status }
                  : status === "blocked" && reason !== undefined
                    ? { status, reason }
                    : { status: "unverified", canCheck: true },
              ];
            }),
      ),
  ).pipe(Atom.withLabel(`server-update-availabilities:${keys}`)),
);

/** Whether each server can get and install its target; every machine answers for itself. */
export const serverUpdateAvailabilitiesAtom = (servers: ReadonlyArray<ServerUpdateTarget>) =>
  availabilitiesByKeys(servers.map(keyOf).join("\n"));

export const checkServerUpdateAgain = (server: ServerUpdateTarget) =>
  appAtomRegistry.refresh(parseKey(keyOf(server)).check);
