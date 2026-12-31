import {
  resolveServerUpdateAvailability,
  selectServerUpdateChecker,
  type ServerUpdateAvailability,
} from "@t3tools/client-runtime/state/server";
import {
  AuthEnvironmentMaintainScope,
  type EnvironmentId,
  sessionGrantsScope,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { environmentSummaries } from "./presentation";
import { serverEnvironment } from "./server";
import { environmentSession } from "./session";

const availabilityByKey = Atom.family((key: string) =>
  Atom.make((get): ServerUpdateAvailability => {
    const [environmentId, targetVersion] = key.split("\n") as [EnvironmentId, string];
    const candidate = (id: EnvironmentId) => ({
      environmentId: id,
      config: get(serverEnvironment.configValueAtom(id)),
    });
    const target = candidate(environmentId);
    const checker = selectServerUpdateChecker(
      target,
      get(environmentSummaries.connectedEnvironmentIdsAtom)
        .filter((id) => {
          const session = get(environmentSession.sessionStateAtom(id));
          return (
            AsyncResult.isSuccess(session) &&
            session.value.authenticated &&
            sessionGrantsScope(session.value, AuthEnvironmentMaintainScope)
          );
        })
        .map(candidate),
    );
    if (checker === null) return { status: "unverified" };
    const platform = target.config?.environment.platform;
    const result = get(
      serverEnvironment.serverUpdateCheck({
        environmentId: checker.environmentId,
        input: {
          targetVersion,
          ...(checker.asksItself || platform === undefined ? {} : { platform }),
        },
      }),
    );
    if (AsyncResult.isInitial(result)) return { status: "checking" };
    return AsyncResult.isSuccess(result)
      ? resolveServerUpdateAvailability(result.value, checker.asksItself)
      : { status: "unverified" };
  }).pipe(Atom.withLabel(`server-update-availability:${key}`)),
);

export const serverUpdateAvailabilityAtom = (environmentId: EnvironmentId, targetVersion: string) =>
  availabilityByKey(`${environmentId}\n${targetVersion}`);
