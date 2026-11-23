import {
  defineSignal,
  defineTool,
  hook,
  ToolTask,
  type HookApi,
  type ToolExecutionApi,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import {
  PiDurableApprovalIntent,
  type PiDurableApprovalDecision,
  type PiDurableParkedApproval,
  type PiDurableThreadCapabilities,
} from "@t3tools/contracts/piDurableHost";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { HostError } from "../protocol/management.ts";
import type { NativeSession } from "./sessions.ts";

const token = defineSignal({
  name: "t3.approval",
  version: 1,
  schema: { type: "string", enum: ["approve", "deny"] },
});
const decisionKey = "decision";
const memoKey = "t3.approval-intent";
const fixtureTool = "needs_approval";
const maxApprovals = 24;
type Context = Parameters<ToolRegistration["execute"]>[2];
type ToolApi = Pick<ToolExecutionApi, "conversationId" | "readSignal" | "memo">;
const decodeIntent = Schema.decodeUnknownOption(PiDurableApprovalIntent);

function sameAuthority(
  left: Pick<PiDurableApprovalIntent, "threadId" | "authorityId" | "permissionRevision">,
  right: Pick<PiDurableApprovalIntent, "threadId" | "authorityId" | "permissionRevision">,
) {
  return (
    left.threadId === right.threadId &&
    left.authorityId === right.authorityId &&
    left.permissionRevision === right.permissionRevision
  );
}

export function makeOfflineApprovals(threadFor: (id: number) => string | undefined) {
  const sessions = new Map<
    number,
    {
      capabilities: PiDurableThreadCapabilities | null;
      signal: AbortSignal;
    }
  >();

  const permits = (capabilities: PiDurableThreadCapabilities | null | undefined) =>
    capabilities?.mcp === true &&
    capabilities.approvals &&
    capabilities.tools.includes(fixtureTool);

  function active(id: number, approval: PiDurableApprovalIntent) {
    const authority = sessions.get(id);
    const granted = authority?.capabilities;
    return (
      authority?.signal.aborted === false &&
      granted != null &&
      permits(granted) &&
      sameAuthority(granted, approval) &&
      threadFor(id) === approval.threadId
    );
  }

  async function intentFor(api: Pick<HookApi, "memo">, context: Context) {
    return Option.getOrUndefined(decodeIntent(await api.memo(memoKey, context)));
  }

  const approvalHook = hook(ToolTask, {
    async beforeTool(call, api, context) {
      if (call.name !== fixtureTool) return;
      let approval = await intentFor(api, context);
      if (approval === undefined) {
        const session = sessions.get(api.conversationId);
        const authority = session?.capabilities;
        if (
          session?.signal.aborted !== false ||
          authority == null ||
          !permits(authority) ||
          threadFor(api.conversationId) !== authority.threadId
        ) {
          return { block: "approval-authority-unavailable" };
        }
        const { threadId, authorityId, permissionRevision } = authority;
        const candidate = {
          threadId,
          authorityId,
          permissionRevision,
          taskId: api.taskId,
          callId: call.id,
          tool: call.name,
        };
        if (Option.isNone(decodeIntent(candidate))) return { block: "approval-stale" };
        approval = await api.memo(memoKey, candidate, context);
      }
      const decision = await api.readSignal(token, decisionKey, context);
      if (decision === undefined) {
        return { sleep: { signals: [token.key(decisionKey)] } };
      }
      if (
        !active(api.conversationId, approval) ||
        !("value" in decision) ||
        decision.value !== "approve"
      ) {
        return { block: "approval-authority-unavailable" };
      }
    },
  });

  async function mayExecute(api: ToolApi, context: Context) {
    const approval = await intentFor(api, context);
    const decision = await api.readSignal(token, decisionKey, context);
    return (
      approval !== undefined &&
      active(api.conversationId, approval) &&
      decision !== undefined &&
      "value" in decision &&
      decision.value === "approve"
    );
  }

  async function intents({ harness, conversation, context }: NativeSession) {
    const { tasks } = await harness.inspect(context);
    return tasks.flatMap(({ record }) => {
      if (
        record.kind !== ToolTask.definition.name ||
        record.conversationId !== conversation.id ||
        record.abortRequested
      )
        return [];
      const approval = Option.getOrUndefined(decodeIntent(record.memos?.[memoKey]));
      return approval?.taskId === record.id ? [{ record, approval }] : [];
    });
  }

  return {
    hook: approvalHook,
    tool: defineTool({
      name: fixtureTool,
      description: "A synthetic local socket test tool.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      async execute(_args, api, context) {
        if (!(await mayExecute(api, context)))
          throw new HostError({ code: "approval-authority-unavailable" });
        return { output: [{ type: "text", text: "approved" }] };
      },
    }),
    async setCapabilities(
      session: NativeSession,
      capabilities: PiDurableThreadCapabilities | null,
      signal: AbortSignal,
      guard: () => void,
    ) {
      const id = session.conversation.id;
      if (capabilities !== null && threadFor(id) !== capabilities.threadId) {
        throw new HostError({ code: "approval-authority-unavailable" });
      }
      guard();
      sessions.set(id, { capabilities, signal });
      if (capabilities !== null && permits(capabilities)) return;
      for (const { record } of await intents(session)) {
        guard();
        await session.harness.signal(record.id, token, decisionKey, "deny", session.context);
      }
    },
    async pending(session: NativeSession) {
      const approvals = (await intents(session)).flatMap(({ record, approval }) =>
        record.state.status === "sleeping" &&
        record.state.signals?.some(
          ({ signal, key }) => signal === token.name && key === decisionKey,
        )
          ? [{ ...approval, binding: session.binding }]
          : [],
      );
      return {
        approvals: approvals.slice(0, maxApprovals),
        truncated: approvals.length > maxApprovals,
      };
    },
    async resolve(
      session: NativeSession,
      approval: PiDurableParkedApproval,
      decision: PiDurableApprovalDecision,
      guard: () => void,
    ) {
      const authorize = () => {
        guard();
        if (!active(session.conversation.id, approval))
          throw new HostError({ code: "approval-authority-unavailable" });
      };
      authorize();
      const included = (await intents(session)).find(({ record }) => record.id === approval.taskId);
      authorize();
      if (included === undefined) return "closed" as const;
      const { record, approval: stored } = included;
      if (
        !sameAuthority(stored, approval) ||
        stored.callId !== approval.callId ||
        stored.tool !== approval.tool
      ) {
        throw new HostError({ code: "approval-stale" });
      }
      const result = await session.harness.signal(
        record.id,
        token,
        decisionKey,
        decision,
        session.context,
      );
      if (result === "invalid") throw new HostError({ code: "approval-stale" });
      return result === "not_found" ? ("closed" as const) : result;
    },
  };
}
