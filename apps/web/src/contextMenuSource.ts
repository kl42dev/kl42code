import type { ContextMenuSource } from "@t3tools/contracts";

// Chromium uses no button for keyboard context menus and zero clicks for keyboard activation.
export function contextMenuSourceOf(
  event: Pick<MouseEvent, "type" | "button" | "detail">,
): ContextMenuSource {
  return (event.type === "click" ? event.detail === 0 : event.button === -1) ? "keyboard" : "mouse";
}

export function isContextMenuKey(event: Pick<KeyboardEvent, "key" | "shiftKey">): boolean {
  return event.key === "ContextMenu" || (event.shiftKey && event.key === "F10");
}

export function keyboardContextMenuPosition(element: HTMLElement): { x: number; y: number } {
  const bounds = element.getBoundingClientRect();
  return { x: bounds.left, y: bounds.bottom };
}
