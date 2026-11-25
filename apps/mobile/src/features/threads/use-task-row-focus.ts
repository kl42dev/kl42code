import type { ThreadTaskKey } from "@t3tools/contracts";
import { type ComponentRef, type RefObject, useCallback, useLayoutEffect, useRef } from "react";
import { findNodeHandle, type View } from "react-native";

import { restoreTaskAccessibilityFocus } from "../../native/NativeTaskFocusScope";

type FocusElement = ComponentRef<typeof View>;

interface TaskFocusRow {
  readonly container: FocusElement | null;
  readonly controls: ReadonlyArray<{
    readonly element: FocusElement | null;
    readonly pending?: boolean;
  }>;
}

export function useTaskRowFocus(
  rowKeys: ReadonlyArray<ThreadTaskKey>,
  heading: RefObject<FocusElement | null>,
) {
  const rows = useRef(new Map<ThreadTaskKey, TaskFocusRow>());
  const order = useRef(rowKeys);
  const cursor = useRef<{
    readonly mode: "accessibility" | "keyboard";
    readonly rowKey: ThreadTaskKey;
    readonly tag: number;
    readonly control: boolean;
    index: number;
  } | null>(null);

  const recover = useCallback(() => {
    const captured = cursor.current;
    if (captured === null || heading.current === null) return;
    const row = rows.current.get(captured.rowKey);
    if (
      row !== undefined &&
      (!captured.control ||
        row.controls.some(({ element }) => findNodeHandle(element) === captured.tag))
    ) {
      return;
    }
    cursor.current = null;
    const keys = order.current;
    const anchor = Math.min(Math.max(captured.index, 0), keys.length);
    let neighbor: FocusElement | null = null;
    const candidate = (key: ThreadTaskKey | undefined) =>
      key === undefined || key === captured.rowKey
        ? null
        : (rows.current
            .get(key)
            ?.controls.find(({ element, pending }) => element !== null && !pending)?.element ??
          null);
    for (let offset = 0; offset < keys.length && neighbor === null; offset += 1) {
      neighbor = candidate(keys[anchor + offset]) ?? candidate(keys[anchor - 1 - offset]);
    }
    if (captured.mode === "keyboard") {
      (neighbor ?? heading.current).focus();
      return;
    }
    const candidates = [neighbor, heading.current]
      .map((element) => findNodeHandle(element))
      .filter((tag) => typeof tag === "number");
    void restoreTaskAccessibilityFocus(captured.tag, candidates)?.catch(() => {
      // The native target can disappear between the React commit and the main-queue call.
    });
  }, [heading]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks the mounted list order for native focus recovery after a React commit
  useLayoutEffect(() => {
    order.current = rowKeys;
    const current = cursor.current;
    if (current === null) return;
    const index = rowKeys.indexOf(current.rowKey);
    if (index >= 0) current.index = index;
    recover();
  }, [recover, rowKeys]);

  const mountRow = useCallback(
    (key: ThreadTaskKey, row: TaskFocusRow) => {
      rows.current.set(key, row);
      if (cursor.current?.rowKey === key) queueMicrotask(recover);
      return () => {
        if (rows.current.get(key) !== row) return;
        rows.current.delete(key);
        if (cursor.current?.rowKey === key) queueMicrotask(recover);
      };
    },
    [recover],
  );

  const onAccessibilityFocusChanged = (tags: ReadonlyArray<number>) => {
    const tag = tags[0];
    if (tag !== undefined) {
      for (const [rowKey, row] of rows.current) {
        const control = row.controls.some(({ element }) => findNodeHandle(element) === tag);
        const containerTag = findNodeHandle(row.container);
        if (control || (typeof containerTag === "number" && tags.includes(containerTag))) {
          cursor.current = {
            mode: "accessibility",
            rowKey,
            tag,
            control,
            index: order.current.indexOf(rowKey),
          };
          return;
        }
      }
    }
    if (cursor.current?.mode === "accessibility") cursor.current = null;
  };

  const onKeyboardFocus = (rowKey: ThreadTaskKey, element: FocusElement | null) => {
    const tag = findNodeHandle(element);
    if (typeof tag === "number") {
      cursor.current = {
        mode: "keyboard",
        rowKey,
        tag,
        control: true,
        index: order.current.indexOf(rowKey),
      };
    }
  };
  const onKeyboardBlur = (element: FocusElement | null) => {
    if (cursor.current?.mode === "keyboard" && cursor.current.tag === findNodeHandle(element)) {
      cursor.current = null;
    }
  };

  return { mountRow, onAccessibilityFocusChanged, onKeyboardFocus, onKeyboardBlur };
}
