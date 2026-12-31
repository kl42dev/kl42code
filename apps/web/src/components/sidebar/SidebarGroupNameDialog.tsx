import { useGT } from "gt-react";
import { useEffect, useId, useState } from "react";
import { create } from "zustand";

import { Button } from "../ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";

/** Rename prefills the current name; create starts empty. */
type NameRequestOptions =
  | { readonly mode: "create" }
  | { readonly mode: "rename"; readonly name: string };
type Request = NameRequestOptions & {
  readonly key: number;
  readonly resolve: (name: string | null) => void;
};
let nextRequestKey = 0;
const useRequest = create<{ request: Request | null }>(() => ({ request: null }));

/** Asks for a sidebar group's name, trimmed and non-empty; null when cancelled. */
export function requestSidebarGroupName(
  options: NameRequestOptions = { mode: "create" },
): Promise<string | null> {
  useRequest.getState().request?.resolve(null);
  return new Promise((resolve) =>
    useRequest.setState({ request: { ...options, key: ++nextRequestKey, resolve } }),
  );
}

function finish(name: string | null) {
  const request = useRequest.getState().request;
  useRequest.setState({ request: null });
  request?.resolve(name);
}

export function SidebarGroupNameDialogHost() {
  const request = useRequest((state) => state.request);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- resolves a pending name request with null when the dialog host unmounts
  useEffect(() => () => finish(null), []);
  return request ? <SidebarGroupNameDialog key={request.key} request={request} /> : null;
}

function SidebarGroupNameDialog({ request }: { readonly request: Request }) {
  const gt = useGT();
  const id = useId();
  const [name, setName] = useState(request.mode === "rename" ? request.name : "");
  const trimmed = name.trim();
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) finish(null);
      }}
    >
      <DialogPopup className="sm:max-w-sm">
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            if (trimmed.length > 0) finish(trimmed);
          }}
        >
          <DialogHeader>
            <DialogTitle>
              {request.mode === "rename" ? gt("Rename Group") : gt("New Group")}
            </DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-2">
              <Label htmlFor={`${id}-name`}>{gt("Name")}</Label>
              <Input
                id={`${id}-name`}
                autoFocus
                onFocus={(event) => event.currentTarget.select()}
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => finish(null)}>
              {gt("Cancel")}
            </Button>
            <Button type="submit" disabled={trimmed.length === 0}>
              {request.mode === "rename" ? gt("Rename") : gt("Create and move")}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
