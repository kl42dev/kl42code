import {
  createRegistry,
  defineTool,
  hook,
  ToolTask,
  type ConversationId,
  type HarnessOptions,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import {
  createBashTool,
  createEditTool,
  createReadTool,
  createWriteTool,
  type ImageProcessor,
} from "@earendil-works/pi-durable/tools";
import type {
  PiDurableExecution,
  PiDurableExecutionPolicy,
  PiDurableHistoryPage,
  PiDurableHistoryQuery,
} from "@t3tools/contracts/piDurableHost";

import { allowsPiDurableExecution } from "../executionPolicy.ts";
import { HostError } from "../protocol/management.ts";
import { makeOfflineApprovals } from "./approvals.ts";
import { instructionSections } from "./instructions.ts";
import { loadToolEnvironment } from "./toolEnvironment.ts";

type Context = Parameters<ToolRegistration["execute"]>[2];
type History = (
  id: ConversationId,
  query: PiDurableHistoryQuery,
  context: Context,
) => Promise<PiDurableHistoryPage>;
const historySearch = "history_search";

export async function makeCodingExecution(
  images?: ImageProcessor,
  { offlineApprovalBridge = false }: { offlineApprovalBridge?: boolean } = {},
) {
  const ToolEnvironment = await loadToolEnvironment();

  return function forStorage(history: History, context: Context) {
    const environments = new Map<number, InstanceType<typeof ToolEnvironment>>();

    function permitted(id: number) {
      const environment = environments.get(id);
      return environment !== undefined && !environment.revoked.signal.aborted;
    }

    function guardTool<T extends ToolRegistration>(tool: T, replay: "safe" | "unsafe"): T {
      return {
        ...tool,
        replay,
        execute(args, api, context) {
          if (!(api.env instanceof ToolEnvironment) || !permitted(api.conversationId)) {
            throw new HostError({ code: "unsupported-runtime-mode" });
          }
          return tool.execute(args, api, api.env.invocationContext(context));
        },
      };
    }

    const registry = createRegistry();
    registry.install({
      name: "t3-coding-tools",
      sections: instructionSections,
      tools: [
        guardTool(createReadTool(images === undefined ? undefined : { images }), "safe"),
        guardTool(createEditTool(), "unsafe"),
        guardTool(createWriteTool(), "unsafe"),
        guardTool(
          createBashTool({
            prepare(execution, api) {
              if (!(api.env instanceof ToolEnvironment))
                throw new HostError({ code: "unsupported-runtime-mode" });
              execution.inheritEnv = false;
              execution.env = api.env.variables;
            },
          }),
          "unsafe",
        ),
        guardTool(
          defineTool({
            name: historySearch,
            description: historySearch,
            parameters: {
              type: "object",
              properties: { query: { type: "string", minLength: 1, maxLength: 256 } },
              required: ["query"],
              additionalProperties: false,
            },
            async execute(args, api, ctx) {
              const query = (args as { query: string }).query;
              const page = await history(api.conversationId, { text: query, limit: 8 }, ctx);
              return {
                output: [
                  {
                    type: "text",
                    text: JSON.stringify(
                      page.rows.map(({ entry, snippet }) => ({
                        entryId: entry.id,
                        kind: entry.kind,
                        snippet,
                      })),
                    ),
                  },
                ],
              };
            },
          }),
          "safe",
        ),
      ],
      hooks: [
        hook(ToolTask, {
          beforeTool: (_call, api) =>
            permitted(api.conversationId) ? undefined : { block: "unsupported-runtime-mode" },
        }),
      ],
    });
    const approvals = offlineApprovalBridge
      ? makeOfflineApprovals((id) =>
          permitted(id) ? environments.get(id)?.variables.T3CODE_THREAD_ID : undefined,
        )
      : undefined;
    if (approvals !== undefined) {
      registry.install({
        name: "fixture-bridge",
        tools: [guardTool(approvals.tool, "unsafe")],
        hooks: [approvals.hook],
      });
    }

    const options = {
      registry,
      env: ({ conversationId }) => environments.get(conversationId),
    } satisfies Pick<HarnessOptions, "registry" | "env">;

    return {
      options,
      approvals,
      async bind(
        id: number,
        execution: PiDurableExecution,
        isIdle: () => Promise<boolean>,
        guard: () => void,
      ) {
        const next = new ToolEnvironment(execution);
        const previous = environments.get(id);
        if (previous?.configuration === next.configuration && permitted(id)) return;
        if (previous !== undefined && !(await isIdle()))
          throw new HostError({ code: "session-busy" });
        guard();
        environments.set(id, next);
      },
      authorize(id: number, policy: PiDurableExecutionPolicy | undefined) {
        if (!allowsPiDurableExecution(policy) || !permitted(id)) {
          throw new HostError({ code: "unsupported-runtime-mode" });
        }
      },
      async updatePolicy(id: number, policy: PiDurableExecutionPolicy) {
        if (!allowsPiDurableExecution(policy)) {
          await environments.get(id)?.revoke(context);
          throw new HostError({ code: "unsupported-runtime-mode" });
        }
      },
      async close() {
        await Promise.all([...environments.values()].map((env) => env.revoke(context)));
        environments.clear();
      },
    };
  };
}

export type CodingExecutionFactory = Awaited<ReturnType<typeof makeCodingExecution>>;
