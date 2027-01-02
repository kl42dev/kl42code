import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ThreadRoster } from "@t3tools/client-runtime/state/thread-roster";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { groupCaptainThreads } from "./captainThreads.logic";

const here = EnvironmentId.make("here");
const there = EnvironmentId.make("there");
const subagent = (childThreadId: string | null, status: string, fields: object = {}) =>
  ({
    childThreadId,
    status,
    title: childThreadId,
    ...fields,
  }) as unknown as ThreadRoster["subagents"][number];
const taken = (threadId: string, active: boolean) => ({
  target: { environmentId: here, threadId: ThreadId.make(threadId), isLocal: true },
  title: threadId,
  status: active ? "running" : "idle",
  active,
});
const asking = (id: string) =>
  ({ environmentId: here, id: ThreadId.make(id), title: id }) as EnvironmentThreadShell;

it("groups a captain's threads once each, the ones that ask first", () => {
  const groups = groupCaptainThreads(
    here,
    {
      subagents: [
        subagent("working", "running"),
        subagent("asks", "running"),
        subagent("failed", "failed"),
        subagent(null, "running"),
        subagent(null, "completed", {
          title: "remote",
          remoteChild: { environmentId: there, threadId: ThreadId.make("remote") },
        }),
      ],
      runThreads: [taken("taken-busy", true), taken("taken-idle", false)],
    },
    [asking("asks"), asking("grandchild")],
  );
  const titles = (group: keyof typeof groups) => groups[group].map(({ title }) => title);
  expect(titles("needsYou")).toEqual(["asks", "grandchild"]);
  expect(titles("working")).toEqual(["working", "taken-busy"]);
  expect(titles("done")).toEqual(["failed", "remote", "taken-idle"]);
  expect(groups.done.find(({ title }) => title === "remote")?.target).toEqual({
    environmentId: there,
    threadId: "remote",
    isLocal: false,
  });
});
