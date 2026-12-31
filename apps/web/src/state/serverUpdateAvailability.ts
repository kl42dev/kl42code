import {
  AuthEnvironmentMaintainScope,
  type EnvironmentId,
  type ServerConfig,
  sessionGrantsScope,
  type ServerUpdateCheckResult,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { environmentSummaries } from "./presentation";
import { serverEnvironment } from "./server";
import { environmentSession } from "./session";

export type ServerUpdateAvailability =
  /** `unverified`: nobody could answer, so the machine finds out itself before it restarts. */
  | { readonly status: "checking" | "available" | "unpublished" | "unverified" }
  | { readonly status: "blocked"; readonly reason: string };

interface CheckCandidate {
  readonly environmentId: EnvironmentId;
  readonly config: ServerConfig | null;
}

const answersChecks = ({ config }: CheckCandidate) =>
  config?.environment.capabilities.serverUpdateReadiness === true;

/** The machine itself knows best. For one too old to ask, any other machine can read the same
 * release list. */
export function selectServerUpdateChecker(
  target: CheckCandidate,
  connected: ReadonlyArray<CheckCandidate>,
): { readonly environmentId: EnvironmentId; readonly asksItself: boolean } | null {
  if (answersChecks(target)) return { environmentId: target.environmentId, asksItself: true };
  const other = connected.find(answersChecks);
  return other === undefined ? null : { environmentId: other.environmentId, asksItself: false };
}

export function resolveServerUpdateAvailability(
  result: ServerUpdateCheckResult,
  asksItself: boolean,
): ServerUpdateAvailability {
  switch (result.status) {
    case "available":
    case "unpublished":
      return { status: result.status };
    case "blocked":
      return asksItself && result.reason !== undefined
        ? { status: "blocked", reason: result.reason }
        : { status: "unverified" };
    case "unknown":
      return { status: "unverified" };
  }
}

const availabilityByKey = Atom.family((key: string) =>
  Atom.make((get): ServerUpdateAvailability => {
    const [environmentId, targetVersion] = key.split("\n") as [EnvironmentId, string];
    const candidate = (id: EnvironmentId): CheckCandidate => ({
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
