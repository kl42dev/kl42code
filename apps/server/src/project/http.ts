import {
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
  EnvironmentHttpApi,
  EnvironmentAuthenticatedPrincipal,
  requiredScopesForProjectMutation,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import {
  annotateEnvironmentRequest,
  failEnvironmentInternal,
  failEnvironmentInvalidRequest,
  requireEnvironmentScope,
} from "../auth/http.ts";
import { traceLocalHandlerWork } from "../cloud/traceRelayRequest.ts";
import { teamHostProject } from "../cloud/TeamHostView.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import * as ProjectCloneTracker from "./ProjectCloneTracker.ts";
import * as ProjectService from "./ProjectService.ts";
import { mutateProjectWithClone } from "./ProjectMutation.ts";

const failProjectMutation = Effect.fn("environment.projects.failMutation")(function* (
  cause: ProjectService.ProjectServiceError | ServerRuntimeStartup.ServerRuntimeStartupError,
) {
  if (
    cause._tag === "ProjectNotFoundError" ||
    cause._tag === "ProjectConflictError" ||
    cause._tag === "ProjectNotEmptyError" ||
    cause._tag === "ProjectSkillsRetirementBlockedError" ||
    cause._tag === "ProjectInvalidError"
  ) {
    return yield* failEnvironmentInvalidRequest("invalid_command");
  }
  return yield* failEnvironmentInternal("project_mutation_failed", cause);
});

export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "projects",
  Effect.fnUntraced(function* (handlers) {
    const projects = yield* ProjectService.ProjectService;
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
    const projectClones = yield* ProjectCloneTracker.ProjectCloneTracker;

    return handlers
      .handle(
        "snapshot",
        Effect.fn("environment.projects.snapshot")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          const session = yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          return yield* projects.snapshot.pipe(
            traceLocalHandlerWork,
            Effect.map((snapshot) =>
              session.teamHost === undefined
                ? snapshot
                : {
                    ...snapshot,
                    projects: snapshot.projects.map(teamHostProject),
                  },
            ),
            Effect.catch((cause) => failEnvironmentInternal("project_snapshot_failed", cause)),
          );
        }),
      )
      .handle(
        "mutate",
        Effect.fn("environment.projects.mutate")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          for (const scope of requiredScopesForProjectMutation(args.payload)) {
            yield* requireEnvironmentScope(scope);
          }
          const principal = yield* EnvironmentAuthenticatedPrincipal;
          const mutation = args.payload;
          const request = yield* HttpServerRequest.HttpServerRequest;
          const operation =
            mutation.type === "project.update" && mutation.checkoutAdmission !== undefined
              ? auth.authenticateHttpRequest(request).pipe(
                  Effect.mapError(
                    () =>
                      new ProjectService.ProjectInvalidError({
                        projectId: mutation.projectId,
                        detail: "Checkout confirmation session expired.",
                      }),
                  ),
                  Effect.flatMap((session) =>
                    mutateProjectWithClone(
                      projects,
                      projectClones,
                      mutation,
                      session.subject === "t3-project-add" &&
                        !session.teamHost &&
                        session.method === "bearer-access-token" &&
                        session.scopes.includes(AuthOrchestrationOperateScope)
                        ? "operator"
                        : undefined,
                    ),
                  ),
                )
              : mutateProjectWithClone(
                  projects,
                  projectClones,
                  mutation,
                  principal.teamHost ? undefined : "client",
                );
          return yield* startup
            .enqueueCommand(operation)
            .pipe(traceLocalHandlerWork, Effect.catch(failProjectMutation));
        }),
      );
  }),
);
