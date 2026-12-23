import {
  bindSkillsDestination,
  watchSkillsDestination,
  type ActionPanel,
  type Detail,
} from "./skillsActionPanel.ts";
import type { SkillsPanelOpen } from "./skillsActions.ts";
import type { SkillsAuthority } from "./skillsAuthority.ts";
import type { SkillsRowView, SkillsView } from "./skillsManager.ts";
import type { SkillsDetailOperation } from "./skillsManagerTypes.ts";
import type { SkillsSources } from "./skillsSources.ts";

const denied = { ok: false, error: "denied" } as const;
const stale = { ok: false, error: "stale" } as const;

export function createSkillsRelayReview({
  read,
  auth,
  sources,
  panel,
  canAct,
  open,
  onRevoked,
}: {
  read: () => SkillsView;
  auth: SkillsAuthority;
  sources: SkillsSources;
  panel: () => ActionPanel | null;
  canAct: () => boolean;
  open: SkillsPanelOpen;
  onRevoked: () => void;
}) {
  function review(
    id: SkillsView["context"]["environmentId"],
    owners: ActionPanel["owners"],
    name: "importRevision" | "previewExport",
    row: SkillsRowView | undefined,
    operation: Extract<SkillsDetailOperation, { kind: "pull" | "publish" }>,
    load: () => Promise<Detail<"pull" | "publish">>,
  ) {
    if (!canAct()) return Promise.resolve(denied);
    const store = sources.store;
    return open(owners, row, operation, async (signal, p) => {
      if (!(await auth.awaitDestination(name, id, signal))) throw denied;
      if (signal.aborted) throw stale;
      const socket = auth.value(id).authorization?.socket;
      if (!socket) throw denied;
      bindSkillsDestination(p, { id, command: name, socket });
      watchReview(p);
      const value = await load();
      if (signal.aborted) store?.cancelReview(value.review.reviewId);
      return value;
    });
  }
  function watchReview(p: ActionPanel) {
    watchSkillsDestination(p, ({ id, socket, command }) =>
      auth.observe(id, ({ authorization }) => {
        if (
          read().visible &&
          panel() === p &&
          (authorization?.socket !== socket || !auth.allows(command, undefined, id))
        )
          onRevoked();
      }),
    );
  }
  return { open: review, watch: watchReview };
}
