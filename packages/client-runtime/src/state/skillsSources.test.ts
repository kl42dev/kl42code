import {
  EnvironmentId,
  DEFAULT_SERVER_SETTINGS,
  type SkillInventoryPage,
} from "@t3tools/contracts";
import type {
  LibraryComponentId,
  LibraryPackageId,
  LibraryRevisionId,
} from "@t3tools/contracts/library";
import { describe, expect, it, vi } from "vite-plus/test";
import { resolveSkillsLaunch } from "../skillsManager.ts";
import type {
  ConnectSkillsChunk,
  ConnectSkillsResult,
  ConnectSkillsSnapshot,
  ConnectSkillsSpace,
  ConnectSkillsStore,
} from "./connectRegistry.ts";
import type { SkillsAuthority } from "./skillsAuthority.ts";
import type { SkillsView } from "./skillsManager.ts";
import { createSkillsSources } from "./skillsSources.ts";

const context = {
  environmentId: EnvironmentId.make("source-host"),
  savedThreadId: null,
  draftProjectId: null,
  isScratch: false,
};
const launch = resolveSkillsLaunch(context, { projects: [] });
const inventoryPage = (snapshotId: string): SkillInventoryPage => ({
  snapshotId,
  checkout: "environment",
  coverage: "held",
  instances: [],
  instancesTruncated: false,
  rows: [],
  nextCursor: null,
});

describe("Skills source generation guards", () => {
  it("labels a held Connect review only from its exact scope ref", () => {
    const account = { origin: "https://relay.invalid", accountId: "first-account", epoch: 1 };
    const scope = "team:00000000-0000-4000-8000-000000000001" as const;
    const heldRef = { ...account, scope, generation: 1 };
    const first: ConnectSkillsSpace = {
      ref: heldRef,
      displayName: "First Account Team",
      role: "owner",
      mode: "skills",
      status: "ready",
      stale: false,
      lastVerifiedAt: 1,
      error: null,
      first: null,
    };
    let snapshot: ConnectSkillsSnapshot = {
      account,
      teamsStatus: "ready",
      evictionGeneration: 0,
      spaces: [first],
    };
    let notify = () => {};
    const store = {
      getSnapshot: () => snapshot,
      subscribe: (listener: () => void) => {
        notify = listener;
        return () => {};
      },
      observeSkillSummaries: () => ({ dispose() {}, setDemand() {} }),
    } as unknown as ConnectSkillsStore;
    const view: SkillsView = { context, launch, tab: "connect", query: "", visible: true };
    const sources = createSkillsSources(
      () => view,
      {} as SkillsAuthority,
      () => {},
      () => {},
    );
    sources.open(store);
    expect(sources.spaceLabel(scope, heldRef)).toEqual({
      kind: "team",
      displayName: first.displayName,
    });

    const replacement = { ...account, accountId: "second-account", epoch: 2 };
    const ref = { ...heldRef, ...replacement };
    snapshot = {
      ...snapshot,
      account: replacement,
      evictionGeneration: 1,
      spaces: [{ ...first, ref, displayName: "Second Account Team" }],
    };
    notify();
    expect(sources.spaceLabel(scope, ref)).toEqual({
      kind: "team",
      displayName: "Second Account Team",
    });
    expect(sources.spaceLabel(scope, heldRef)).toEqual({ kind: "unresolved-team" });
    sources.close();
  });

  it("does not notify or schedule a request when a detached inventory read settles", async () => {
    const late = Promise.withResolvers<SkillInventoryPage>();
    const fresh = Promise.withResolvers<SkillInventoryPage>();
    const published = Promise.withResolvers<void>();
    const call = vi.fn().mockReturnValueOnce(late.promise).mockReturnValueOnce(fresh.promise);
    const auth = {
      allows: () => true,
      call,
      value: () => ({
        config: null,
        authorization: {
          config: {
            environment: { capabilities: { skillInventory: true } },
            settings: DEFAULT_SERVER_SETTINGS,
          },
        },
      }),
    } as unknown as SkillsAuthority;
    const view: SkillsView = { context, launch, tab: "environment", query: "", visible: true };
    const changed = vi.fn(() => {
      if (sources.snapshot().sources[0]?.status === "ready") published.resolve();
    });
    const sources = createSkillsSources(
      () => view,
      auth,
      changed,
      () => {},
    );
    sources.start("inventory");
    sources.start("inventory");
    fresh.resolve(inventoryPage("fresh"));
    await published.promise;
    const notices = changed.mock.calls.length;
    late.resolve(inventoryPage("detached"));
    await late.promise;
    expect(call).toHaveBeenCalledTimes(2);
    expect(call).toHaveBeenNthCalledWith(
      1,
      "listSkillInventory",
      expect.objectContaining({ includePlacements: true }),
      expect.objectContaining({ aborted: true }),
    );
    expect(changed).toHaveBeenCalledTimes(notices);
  });

  it("keeps Local import times and treats a package-filtered catalog as incomplete", async () => {
    const packageId = "fixture-kit" as LibraryPackageId;
    const revisionId = `sha256:${"a".repeat(64)}` as LibraryRevisionId;
    const importedAt = "2026-02-01T00:00:00Z";
    const view: SkillsView = { context, launch, tab: "library", query: "", visible: true };
    const call = vi.fn(async () => ({
      status: "ready",
      items: [
        {
          kind: "skill",
          packageId,
          revisionId,
          importedAt,
          skillName: "Review",
          packageName: "Fixture kit",
          componentId: "review" as LibraryComponentId,
        },
      ],
      nextCursor: null,
    }));
    const auth = {
      allows: () => true,
      call,
      value: () => ({
        config: null,
        authorization: { config: { librarySkillSummaries: 1 } },
      }),
    } as unknown as SkillsAuthority;
    let published = Promise.withResolvers<void>();
    const sources = createSkillsSources(
      () => view,
      auth,
      () => {
        if (
          sources.snapshot().sources.some(({ id, status }) => id === "local" && status === "ready")
        )
          published.resolve();
      },
      () => {},
    );
    sources.start("local");
    await published.promise;
    const complete = sources.placementData();
    expect(complete.complete).toBe(true);
    expect(complete.importedAt(complete.local[0]!)).toBe(importedAt);
    published = Promise.withResolvers<void>();
    sources.setFilter(packageId);
    await published.promise;
    expect(sources.placementData().complete).toBe(false);
    expect(call).toHaveBeenLastCalledWith(
      "listLibrarySkillSummaries",
      { limit: 100, packageId },
      expect.any(AbortSignal),
    );
    sources.close();
  });

  it("does not complete removal evidence from a continuation withdrawn during a scoped outage", async () => {
    const account = { origin: "https://relay.invalid", accountId: "fixture-account", epoch: 1 };
    const source = { ...account, scope: "private", generation: 1 } as const;
    const packageId = "fixture-kit" as LibraryPackageId;
    const oldRevision = `sha256:${"a".repeat(64)}` as LibraryRevisionId;
    const newRevision = `sha256:${"b".repeat(64)}` as LibraryRevisionId;
    const component = "old-component" as LibraryComponentId;
    const survivor = "new-component" as LibraryComponentId;
    const oldDate = "2026-01-01T00:00:00.000Z";
    const newDate = "2026-02-01T00:00:00.000Z";
    function version(
      revisionId: LibraryRevisionId,
      publishedAt: string,
      componentId: LibraryComponentId,
      cursor: string | null,
    ): ConnectSkillsSpace {
      return {
        ref: source,
        displayName: "Fixture",
        role: "owner",
        status: "ready",
        mode: "skills",
        stale: false,
        lastVerifiedAt: 1,
        error: null,
        first: {
          kind: "packages",
          nextCursor: null,
          packages: [
            {
              packageId,
              latestPublishedAt: publishedAt,
              revisionCount: 1,
              head: {
                revisionId,
                name: null,
                version: null,
                publishedAt,
                publisher: null,
                summaryStatus: "ok",
                skills: [{ componentId, name: componentId }],
                skillsComplete: cursor === null,
                skillsNextCursor: cursor,
              },
            },
          ],
        },
      };
    }
    const previous = version(oldRevision, oldDate, component, null);
    const present = version(newRevision, newDate, survivor, "next");
    const late = Promise.withResolvers<ConnectSkillsResult<ConnectSkillsChunk>>();
    const fresh = Promise.withResolvers<ConnectSkillsResult<ConnectSkillsChunk>>();
    const loadMore = vi.fn().mockReturnValueOnce(late.promise).mockReturnValueOnce(fresh.promise);
    let snapshot: ConnectSkillsSnapshot = {
      account,
      spaces: [previous],
      teamsStatus: "ready",
      evictionGeneration: 0,
    };
    let notify = () => {};
    const store = {
      getSnapshot: () => snapshot,
      loadMore,
      subscribe: (listener: () => void) => {
        notify = listener;
        return () => {};
      },
      observeSkillSummaries: () => ({ dispose() {}, setDemand() {} }),
    } as unknown as ConnectSkillsStore;
    const view: SkillsView = { context, launch, tab: "connect", query: "", visible: true };
    const sources = createSkillsSources(
      () => view,
      {} as SkillsAuthority,
      () => {},
      () => {},
    );
    const update = (space: ConnectSkillsSpace) => {
      snapshot = { ...snapshot, spaces: [space] };
      notify();
    };
    sources.open(store);
    const ref = sources.rows()[0]!.view.chips[0]!.ref;
    update(present);
    update({ ...present, status: "error", stale: true, error: "offline" });
    update(present);
    late.resolve({
      ok: true,
      value: {
        kind: "head-skills",
        packageId,
        revisionId: newRevision,
        nextCursor: null,
        revisions: [
          {
            packageId,
            revisionId: newRevision,
            name: null,
            version: null,
            fileCount: 1,
            totalBytes: 1,
            publishedAt: newDate,
            sourceEnvironmentId: null,
            summaryStatus: "ok",
            skillsComplete: true,
            skills: [],
          },
        ],
      },
    });
    await late.promise;
    expect(loadMore).toHaveBeenCalledTimes(2);
    expect(sources.compare(ref, component)).toBe("unknown");
    sources.close();
    fresh.resolve({ ok: false, error: "offline" });
    await fresh.promise;
  });
});
