import * as Schema from "effect/Schema";
import { GitPreparePullRequestThreadInput, GitRunStackedActionInput } from "./git.ts";
import {
  AuthAccessWriteScope,
  AuthStandardClientScopes,
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthEnvironmentMaintainScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthPreviewOperateScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  AuthSourceControlWriteScope,
  AuthTerminalOperateScope,
  type AuthEnvironmentScope,
  mcpClientScopes,
} from "./auth.ts";
import { PeerLinkLinkPairingInput } from "./peerLink.ts";
import { ORCHESTRATION_V2_WS_METHODS, type OrchestrationV2Command } from "./orchestrationV2.ts";
import { WS_METHODS } from "./rpc.ts";

/** Incremental client enforcement; the server still authorizes every request. */
export const CLIENT_GUARDED_RPC_SCOPES = {
  [WS_METHODS.agentSessionsScan]: AuthOrchestrationReadScope,
  [WS_METHODS.agentSessionsImport]: AuthOrchestrationOperateScope,
  [WS_METHODS.libraryList]: AuthOrchestrationReadScope,
  [WS_METHODS.libraryListSkillSummaries]: AuthFilesystemReadScope,
  [WS_METHODS.libraryReadRevision]: AuthOrchestrationReadScope,
  [WS_METHODS.libraryPreviewExport]: AuthFilesystemReadScope,
  [WS_METHODS.libraryExportRevision]: AuthFilesystemReadScope,
  [WS_METHODS.libraryImportRevision]: AuthSettingsWriteScope,
  [WS_METHODS.libraryPreviewTransfer]: AuthFilesystemReadScope,
  [WS_METHODS.libraryTransfer]: AuthFilesystemReadScope,
  [WS_METHODS.libraryInspect]: AuthFilesystemReadScope,
  [WS_METHODS.libraryImport]: AuthFilesystemReadScope,
  [WS_METHODS.libraryGetSelection]: AuthOrchestrationReadScope,
  [WS_METHODS.libraryPreviewSelection]: AuthOrchestrationReadScope,
  [WS_METHODS.libraryCommitSelection]: AuthSettingsWriteScope,
  [WS_METHODS.libraryInspectCheckout]: AuthFilesystemReadScope,
  [WS_METHODS.libraryWriteCheckoutLock]: AuthFilesystemWriteScope,
  // Inspecting a remote source makes the server download it, so it needs the import's grant.
  [WS_METHODS.libraryInspectSource]: AuthSettingsWriteScope,
  [WS_METHODS.libraryImportSource]: AuthSettingsWriteScope,
  [WS_METHODS.libraryAuthorMcpPackage]: AuthSettingsWriteScope,
  [WS_METHODS.projectSetupInspect]: AuthFilesystemReadScope,
  [WS_METHODS.projectSetupPreview]: AuthFilesystemReadScope,
  [WS_METHODS.projectSetupApply]: AuthFilesystemWriteScope,
  [WS_METHODS.projectSetupAdvise]: AuthSettingsWriteScope,
  // Lists what `server.refreshProviders` already shows per provider, for every provider at once.
  [WS_METHODS.activePromptsListSkills]: AuthOrchestrationReadScope,
  [WS_METHODS.activePromptsReadSkill]: AuthFilesystemReadScope,
  [WS_METHODS.activePromptsWriteSkill]: AuthFilesystemWriteScope,
  [WS_METHODS.activePromptsCreateSkill]: AuthFilesystemWriteScope,
  [WS_METHODS.activePromptsDeleteSkill]: AuthFilesystemWriteScope,
  [WS_METHODS.skillsListInventory]: AuthOrchestrationReadScope,
  // clientRpcRequiredScopes pairs this with filesystem:read before opening any file.
  [WS_METHODS.skillsReadFile]: AuthOrchestrationReadScope,
  [WS_METHODS.skillsPreviewOperation]: AuthOrchestrationReadScope,
  [WS_METHODS.skillsApplyOperation]: AuthFilesystemWriteScope,
  [WS_METHODS.skillsPreviewUndo]: AuthOrchestrationReadScope,
  [WS_METHODS.skillsApplyUndo]: AuthFilesystemWriteScope,
  [WS_METHODS.skillsListOperations]: AuthOrchestrationReadScope,
  [WS_METHODS.activePromptsGetProjectHarnessPins]: AuthSettingsWriteScope,
  [WS_METHODS.activePromptsSetProjectHarnessPins]: AuthSettingsWriteScope,
  [ORCHESTRATION_V2_WS_METHODS.dispatchGuardedRemoteComposerStop]: AuthOrchestrationOperateScope,
  [ORCHESTRATION_V2_WS_METHODS.subscribeRemoteComposerStop]: AuthOrchestrationOperateScope,
  [ORCHESTRATION_V2_WS_METHODS.readThreadTools]: AuthOrchestrationReadScope,
  [WS_METHODS.threadInstructionsRead]: AuthOrchestrationReadScope,
  [WS_METHODS.threadContextFilesList]: AuthOrchestrationReadScope,
  [WS_METHODS.providerAuthRemoveMethod]: AuthProvidersManageScope,
  // An MCP sign-in stores a credential for the agent, as an account sign-in does.
  [WS_METHODS.providerMcpSignInStart]: AuthProvidersManageScope,
  [WS_METHODS.providerMcpSignInComplete]: AuthProvidersManageScope,
  [WS_METHODS.previewClose]: AuthPreviewOperateScope,
  // Stopping a server signals its processes, as closing a terminal does.
  [WS_METHODS.previewStopLocalServer]: AuthTerminalOperateScope,
  [WS_METHODS.serverRunStorageCleanup]: AuthSettingsWriteScope,
  // Restarts the server, as an update does.
  [WS_METHODS.serverReclaimDatabaseSpace]: AuthEnvironmentMaintainScope,
  [WS_METHODS.serverCheckOtlpEndpoint]: AuthSettingsWriteScope,
  [WS_METHODS.serverCheckSecretSource]: AuthSettingsWriteScope,
  // Listing models spends the stored API key, so only those who can choose a model may.
  [WS_METHODS.serverListTextGeneratorModels]: AuthSettingsWriteScope,
  [WS_METHODS.serverConfigureModelGateway]: AuthProvidersManageScope,
  [WS_METHODS.serverRefreshProviders]: AuthOrchestrationReadScope,
  [WS_METHODS.serverReadProviderInventory]: AuthOrchestrationReadScope,
  [WS_METHODS.serverStopProviderHost]: AuthProvidersManageScope,
  [WS_METHODS.serverRetryProviderHostRecovery]: AuthProvidersManageScope,
  // OMP settings include provider endpoints and stored-credential markers.
  [WS_METHODS.serverGetOmpSettings]: AuthProvidersManageScope,
  [WS_METHODS.serverSetOmpSetting]: AuthProvidersManageScope,
  [WS_METHODS.serverGetOmpModelRoles]: AuthOrchestrationReadScope,
  [WS_METHODS.serverSetOmpModelRole]: AuthProvidersManageScope,
  [WS_METHODS.pullRequestsRunAction]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsUpdate]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsComment]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsUpdateComment]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSubmitReview]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsReplyToThread]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetThreadResolution]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetReaction]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetFilesViewed]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsRequestReviewers]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetLabels]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesCreate]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesComment]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesUpdate]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesSetState]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesReact]: AuthSourceControlWriteScope,
  // A tracker credential and a project's binding are settings, saved under the same grant.
  [WS_METHODS.issueTrackersConnect]: AuthSettingsWriteScope,
  [WS_METHODS.issueTrackersBindProject]: AuthSettingsWriteScope,
  // Writing a guide runs a model on this environment's providers, which reading one does not.
  [WS_METHODS.pullRequestsGenerateReviewGuide]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectsCreateFromThread]: AuthOrchestrationOperateScope,
  [WS_METHODS.sourceControlCloneRepository]: AuthSourceControlWriteScope,
  [WS_METHODS.sourceControlPublishRepository]: AuthSourceControlWriteScope,
  [WS_METHODS.sourceControlStar]: AuthSourceControlWriteScope,
  // Signing in replaces the server's GitHub credential, as saving a token in Settings does.
  [WS_METHODS.sourceControlSignInStart]: AuthSettingsWriteScope,
  [WS_METHODS.sourceControlSignInWait]: AuthSettingsWriteScope,
  [WS_METHODS.sourceControlSignInCancel]: AuthSettingsWriteScope,
  [WS_METHODS.projectCloneStart]: AuthSourceControlWriteScope,
  [WS_METHODS.projectCloneCancel]: AuthSourceControlWriteScope,
  [WS_METHODS.projectCloneRetry]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsPull]: AuthSourceControlWriteScope,
  [WS_METHODS.gitRunStackedAction]: AuthSourceControlWriteScope,
  [WS_METHODS.gitPreparePullRequestThread]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsCreateWorktree]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsRemoveWorktree]: AuthSourceControlWriteScope,
  [WS_METHODS.workspaceAddTaskFolderRepository]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsCreateRef]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsSwitchRef]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsInit]: AuthSourceControlWriteScope,

  // Starts an agent session on this environment that can read its logs and database.
  [WS_METHODS.serverPrepareTriage]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksUpsert]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksSetEnabled]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksDelete]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksRunNow]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksRotateWebhookToken]: AuthOrchestrationOperateScope,
  [ORCHESTRATION_V2_WS_METHODS.stopWorkflow]: AuthOrchestrationOperateScope,
  [ORCHESTRATION_V2_WS_METHODS.applyThreadTaskAction]: AuthOrchestrationOperateScope,
  // Force stop kills agent processes, as Stop on a terminal does.
  [ORCHESTRATION_V2_WS_METHODS.contextRescueStart]: AuthOrchestrationOperateScope,
  [ORCHESTRATION_V2_WS_METHODS.contextRescueDiscard]: AuthOrchestrationOperateScope,
  [ORCHESTRATION_V2_WS_METHODS.forceStopThread]: AuthOrchestrationOperateScope,
  [ORCHESTRATION_V2_WS_METHODS.holdQueuedRunForEdit]: AuthOrchestrationOperateScope,
  [ORCHESTRATION_V2_WS_METHODS.steerNativeChild]: AuthOrchestrationOperateScope,
  // A guest link hands thread access to someone outside, like a pairing link.
  [WS_METHODS.guestShareCreate]: AuthAccessWriteScope,
  // A webhook sends thread activity to someone outside, for as long as it exists.
  [WS_METHODS.outboundWebhooksUpsert]: AuthAccessWriteScope,
  [WS_METHODS.outboundWebhooksSetEnabled]: AuthAccessWriteScope,
  [WS_METHODS.outboundWebhooksDelete]: AuthAccessWriteScope,
  [WS_METHODS.outboundWebhooksRotateSecret]: AuthAccessWriteScope,
  [WS_METHODS.outboundWebhooksTest]: AuthAccessWriteScope,
  // Reopening a ping, or resuming wakes, can start a turn in the thread.
  [WS_METHODS.threadPingsUpdate]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadPingsSetWakesPaused]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadEventSubscriptionsDelete]: AuthOrchestrationOperateScope,
  // clientRpcRequiredScopes overrides this with every standard-client scope.
  [WS_METHODS.peerLinksExportTransfer]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksLink]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksUnlink]: AuthAccessWriteScope,
  // A link lets every agent here reach the other environment: Settings' bar.
  [WS_METHODS.peerLinksAnswerRequest]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksPairClient]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksPairLink]: AuthAccessWriteScope,
} as const;
export type ClientGuardedRpcTag = keyof typeof CLIENT_GUARDED_RPC_SCOPES;

const decodePrepareThread = Schema.decodeUnknownSync(GitPreparePullRequestThreadInput);
const decodeStackedAction = Schema.decodeUnknownSync(GitRunStackedActionInput);
const decodeLinkPairing = Schema.decodeUnknownSync(PeerLinkLinkPairingInput);

const OPERATE_ONLY_COMMANDS: ReadonlySet<string> = new Set<OrchestrationV2Command["type"]>([
  "thread.context-policy.set",
  "thread.context-rescue-order.set",
  "thread.note.set",
  "thread.link.record",
  "thread.link.hide",
  "thread.link.unhide",
  "thread.link.remove",
]);

export function clientRpcRequiredScopes(
  method: string,
  input: unknown,
): readonly AuthEnvironmentScope[] {
  if (method === WS_METHODS.serverConfigureModelGateway)
    return [AuthProvidersManageScope, AuthSettingsWriteScope];
  if (
    method === WS_METHODS.serverStopProviderHost ||
    method === WS_METHODS.serverRetryProviderHostRecovery
  )
    return [AuthProvidersManageScope, AuthOrchestrationOperateScope];
  if (
    method === ORCHESTRATION_V2_WS_METHODS.dispatchCommand &&
    typeof input === "object" &&
    input !== null &&
    "type" in input &&
    typeof input.type === "string" &&
    OPERATE_ONLY_COMMANDS.has(input.type)
  )
    return [AuthOrchestrationOperateScope];
  if (method === WS_METHODS.peerLinksExportTransfer) return AuthStandardClientScopes;
  if (method === WS_METHODS.gitPreparePullRequestThread && input !== undefined) {
    const payload = decodePrepareThread(input);
    if (payload.mode === "worktree" && payload.threadId !== undefined)
      return [AuthSourceControlWriteScope, AuthOrchestrationOperateScope];
  }
  if (method === WS_METHODS.gitRunStackedAction && input !== undefined) {
    const payload = decodeStackedAction(input);
    if (
      payload.threadId !== undefined &&
      (payload.action === "create_pr" || payload.action === "commit_push_pr")
    )
      return [AuthSourceControlWriteScope, AuthOrchestrationReadScope];
  }
  if (method === WS_METHODS.libraryTransfer || method === WS_METHODS.libraryPreviewTransfer)
    return [AuthFilesystemReadScope, AuthSettingsWriteScope];
  if (method === WS_METHODS.libraryImport) return [AuthFilesystemReadScope, AuthSettingsWriteScope];
  if (
    method === WS_METHODS.libraryInspectCheckout &&
    typeof input === "object" &&
    input !== null &&
    "threadId" in input &&
    input.threadId !== undefined
  )
    return [AuthFilesystemReadScope, AuthOrchestrationReadScope];
  // A lock changes what agents in the checkout load, as a saved selection does.
  if (method === WS_METHODS.projectSetupApply || method === WS_METHODS.libraryWriteCheckoutLock)
    return [AuthFilesystemWriteScope, AuthSettingsWriteScope];
  if (method === WS_METHODS.projectSetupAdvise)
    return [AuthFilesystemReadScope, AuthSettingsWriteScope];
  if (
    method === WS_METHODS.skillsReadFile ||
    method === WS_METHODS.skillsPreviewOperation ||
    method === WS_METHODS.skillsPreviewUndo ||
    method === WS_METHODS.skillsListOperations
  )
    return [AuthOrchestrationReadScope, AuthFilesystemReadScope];
  if (method === WS_METHODS.skillsApplyOperation || method === WS_METHODS.skillsApplyUndo)
    return [AuthOrchestrationReadScope, AuthFilesystemReadScope, AuthFilesystemWriteScope];
  // Checking a secret source resolves a caller-named reference and applies it to providers.
  if (method === WS_METHODS.serverCheckSecretSource) {
    return [AuthSettingsWriteScope, AuthProvidersManageScope];
  }
  // Handing out access takes holding it: the caller gets back a credential it can spend itself.
  if (method === WS_METHODS.peerLinksPairLink && input !== undefined) {
    const held = mcpClientScopes(decodeLinkPairing(input).access);
    return [AuthAccessWriteScope, ...held];
  }
  if (method === WS_METHODS.guestShareCreate) {
    return [AuthAccessWriteScope, AuthOrchestrationReadScope];
  }
  return Object.hasOwn(CLIENT_GUARDED_RPC_SCOPES, method)
    ? [CLIENT_GUARDED_RPC_SCOPES[method as ClientGuardedRpcTag]]
    : [];
}
