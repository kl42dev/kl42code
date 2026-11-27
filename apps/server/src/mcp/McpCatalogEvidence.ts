import {
  type ProjectId,
  type ProviderInstanceId,
  type ThreadId,
  type ThreadToolsSnapshot,
  ThreadToolsToolName,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";

import type { McpInvocationScope } from "./McpInvocationContext.ts";

const MAX_ENTRIES = 256;
export const FORGE_EVIDENCE_TTL_MS = 60_000;
const toolBits = new Map<string, bigint>(
  ThreadToolsToolName.literals.map((name, index) => [name, 1n << BigInt(index)]),
);
const isToolName = (name: string): name is ThreadToolsToolName => toolBits.has(name);
const noDeferredTools: ReadonlySet<ThreadToolsToolName> = new Set();

export interface ForgeObservation {
  readonly projectId: ProjectId;
  readonly available: boolean;
  readonly observedAt: number;
}

interface CatalogQuery {
  readonly credentialId: string | undefined;
  readonly threadId: ThreadId;
  readonly instanceId: ProviderInstanceId;
  readonly delegated: boolean;
  readonly forge: boolean | undefined;
  readonly links: boolean | undefined;
  readonly policyRevision?: number;
}

interface CatalogView {
  readonly catalog: ThreadToolsSnapshot["catalog"];
  readonly plain: boolean;
  readonly deferred: boolean;
  readonly deferredTools: ReadonlySet<ThreadToolsToolName>;
  readonly evidence: (
    name: ThreadToolsToolName,
  ) => ThreadToolsSnapshot["groups"][number]["tools"][number]["serverListEvidence"];
}

interface ListRequest {
  readonly mode: "plain" | "deferred";
  readonly loaded: ReadonlySet<ThreadToolsToolName>;
}

interface ListObservation {
  readonly threadId: ThreadId;
  readonly instanceId: ProviderInstanceId;
  readonly delegated: boolean;
  readonly forge: boolean | undefined;
  readonly links: boolean | undefined;
  readonly returnedAt: number;
  readonly everListed: bigint;
  readonly alwaysListed: bigint;
}

type Lists = Readonly<Partial<Record<ListRequest["mode"], ListObservation>>>;

export class McpCatalogEvidence extends Context.Service<
  McpCatalogEvidence,
  {
    readonly observeForge: (threadId: ThreadId, observation: ForgeObservation) => void;
    readonly readForge: (
      threadId: ThreadId,
      projectId: ProjectId,
      now: number,
    ) => ForgeObservation | undefined;
    readonly exposureChanged: (
      credentialId: string,
      names: ReadonlySet<string> | undefined,
    ) => void;
    readonly markListRequest: (invocation: McpInvocationScope, mode: ListRequest["mode"]) => void;
    readonly hasListRequest: (invocation: McpInvocationScope) => boolean;
    readonly observeList: (
      invocation: McpInvocationScope,
      result: ReadonlyArray<string>,
      returnedAt: number,
    ) => void;
    readonly read: (query: CatalogQuery) => CatalogView;
  }
>()("t3/mcp/McpCatalogEvidence") {}

function remember<K, V>(entries: Map<K, V>, key: K, value: V): void {
  entries.delete(key);
  entries.set(key, value);
  const oldest = entries.keys().next();
  if (entries.size > MAX_ENTRIES && !oldest.done) entries.delete(oldest.value);
}

const sameAvailability = (
  previous: ListObservation,
  current: Pick<ListObservation, "threadId" | "instanceId" | "delegated" | "forge" | "links">,
) =>
  previous.threadId === current.threadId &&
  previous.instanceId === current.instanceId &&
  previous.delegated === current.delegated &&
  previous.forge === current.forge &&
  previous.links === current.links;

export const layer = Layer.sync(McpCatalogEvidence, () => {
  const lists = new Map<string, Lists>();
  const forge = new Map<ThreadId, ForgeObservation>();
  const exposure = new Map<string, ReadonlySet<ThreadToolsToolName>>();
  const requests = new WeakMap<McpInvocationScope, ListRequest>();
  const loaded = (id: string) => exposure.get(id) ?? noDeferredTools;

  return McpCatalogEvidence.of({
    observeForge: (threadId, observation) => remember(forge, threadId, observation),
    readForge: (threadId, projectId, now) => {
      const result = forge.get(threadId);
      return result?.projectId === projectId &&
        now >= result.observedAt &&
        now - result.observedAt < FORGE_EVIDENCE_TTL_MS
        ? result
        : undefined;
    },
    exposureChanged: (id, names) => {
      if (names === undefined) exposure.delete(id);
      else {
        const normalized = new Set([...names].filter(isToolName));
        const previous = loaded(id);
        if (
          previous.size === normalized.size &&
          [...normalized].every((name) => previous.has(name))
        ) {
          remember(exposure, id, previous);
          return;
        }
        remember(exposure, id, normalized);
      }
      const plain = lists.get(id)?.plain;
      if (plain === undefined) lists.delete(id);
      else remember(lists, id, { plain });
    },
    markListRequest: (invocation, mode) => {
      if (
        invocation.thread === undefined ||
        invocation.client !== undefined ||
        requests.has(invocation)
      )
        return;
      requests.set(invocation, { mode, loaded: loaded(invocation.thread.providerSessionId) });
    },
    hasListRequest: (invocation) => requests.has(invocation),
    observeList: (invocation, result, returnedAt) => {
      const request = requests.get(invocation);
      if (invocation.thread === undefined || request === undefined) return;
      const { providerSessionId: id, threadId, providerInstanceId: instanceId } = invocation.thread;
      if (request.mode === "deferred" && request.loaded !== loaded(id)) return;
      const bitset = result.reduce((mask, name) => mask | (toolBits.get(name) ?? 0n), 0n);
      const scope = {
        threadId,
        instanceId,
        delegated: invocation.thread.subagent === true,
        forge: invocation.forge,
        links: invocation.linkedEnvironments,
      };
      const current = lists.get(id);
      const previous = current?.[request.mode];
      const matching =
        previous !== undefined && sameAvailability(previous, scope) ? previous : undefined;
      remember(lists, id, {
        ...current,
        [request.mode]: {
          ...scope,
          returnedAt,
          everListed: (matching?.everListed ?? 0n) | bitset,
          alwaysListed: (matching?.alwaysListed ?? bitset) & bitset,
        },
      });
    },
    read: ({ credentialId, policyRevision, ...scope }) => {
      const current =
        credentialId === undefined || (policyRevision ?? 0) !== 0
          ? undefined
          : lists.get(credentialId);
      const plain =
        current?.plain !== undefined && sameAvailability(current.plain, scope)
          ? current.plain
          : undefined;
      const deferred =
        current?.deferred !== undefined && sameAvailability(current.deferred, scope)
          ? current.deferred
          : undefined;
      const mode =
        plain !== undefined && deferred !== undefined
          ? "mixed"
          : plain !== undefined
            ? "plain"
            : deferred !== undefined
              ? "server_deferred"
              : "unknown";
      return {
        catalog:
          mode === "unknown"
            ? { mode, provenance: "unknown", model: "unconfirmed" }
            : {
                mode,
                provenance: "server_list",
                model: "unconfirmed",
                listReturnedAt: Math.max(plain?.returnedAt ?? 0, deferred?.returnedAt ?? 0),
              },
        plain: plain !== undefined,
        deferred: deferred !== undefined,
        deferredTools: credentialId === undefined ? noDeferredTools : loaded(credentialId),
        evidence: (name) => {
          if (plain === undefined && deferred === undefined) return "unknown";
          const bit = toolBits.get(name) ?? 0n;
          if ((((plain?.everListed ?? 0n) | (deferred?.everListed ?? 0n)) & bit) === 0n)
            return "omitted";
          if ((bit & (plain?.alwaysListed ?? bit) & (deferred?.alwaysListed ?? bit)) === 0n)
            return "mixed";
          return "included";
        },
      };
    },
  });
});
