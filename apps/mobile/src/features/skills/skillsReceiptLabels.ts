import type { SkillsFileReceipt } from "@t3tools/client-runtime/state/skillsManager";

import { formatSkillsError, unavailableReasonLabel, type GtFn } from "./skillsReasonLabels";

export function fileReceiptMessage(
  receipt: SkillsFileReceipt,
  gt: GtFn,
): { readonly tone: "info" | "warning" | "error"; readonly text: string } {
  const target = receipt.targetLabel;
  switch (receipt.kind) {
    case "saved":
      return {
        tone: "info",
        text: gt("Saved {name} ({target}).", { name: receipt.name, target }),
      };
    case "conflict":
      return {
        tone: "warning",
        text:
          receipt.operation === "save"
            ? gt("Could not save {name} ({target}): file changed elsewhere.", {
                name: receipt.name,
                target,
              })
            : gt("Could not delete {name} ({target}): file changed elsewhere.", {
                name: receipt.name,
                target,
              }),
      };
    case "failed":
      return {
        tone: "error",
        text: gt("{name} ({target}): {reason}", {
          name: receipt.name,
          target,
          reason: formatSkillsError(receipt.reason, gt),
        }),
      };
    case "not-deleted":
      return {
        tone: "warning",
        text: gt("{name} was not deleted ({target}).", { name: receipt.name, target }),
      };
    case "deleted": {
      const { pin } = receipt;
      if (pin.kind === "failed") {
        return {
          tone: "warning",
          text: gt("Deleted {name} ({target}), but pins were not updated ({reason}).", {
            name: receipt.name,
            target,
            reason: formatSkillsError(pin.reason, gt),
          }),
        };
      }
      if (pin.kind === "kept-copy") {
        return {
          tone: "info",
          text: gt("Deleted {name} ({target}). Pin kept because another copy remains.", {
            name: receipt.name,
            target,
          }),
        };
      }
      if (pin.kind === "kept-unknown") {
        return {
          tone: "warning",
          text: gt(
            "Deleted {name} ({target}). Pin kept because remaining copies could not be confirmed.",
            { name: receipt.name, target },
          ),
        };
      }
      if (pin.kind === "removed") {
        return {
          tone: "info",
          text: gt("Deleted {name} and removed its pin ({target}).", {
            name: receipt.name,
            target,
          }),
        };
      }
      return {
        tone: "info",
        text: gt("Deleted {name} ({target}).", { name: receipt.name, target }),
      };
    }
    case "created": {
      const { pin } = receipt;
      if (pin.kind === "pinned") {
        return {
          tone: "info",
          text: gt("Created and pinned {name} ({target}).", { name: receipt.name, target }),
        };
      }
      if (pin.kind === "failed") {
        return {
          tone: "warning",
          text: gt("Created {name} ({target}), but it was not pinned ({reason}).", {
            name: receipt.name,
            target,
            reason: formatSkillsError(pin.reason, gt),
          }),
        };
      }
      if (receipt.createdCopy.kind === "not-discovered-yet" || pin.reason === "not-discovered") {
        return {
          tone: "warning",
          text: gt(
            "Created {name} ({target}), but the provider does not list it yet. Refresh to pin it later.",
            { name: receipt.name, target },
          ),
        };
      }
      if (pin.reason === "not-requested") {
        return {
          tone: "info",
          text: gt("Created {name} ({target}).", { name: receipt.name, target }),
        };
      }
      return {
        tone: "info",
        text: gt("Created {name} ({target}). Not pinned: {reason}", {
          name: receipt.name,
          target,
          reason: unavailableReasonLabel(pin.reason, gt),
        }),
      };
    }
  }
}
