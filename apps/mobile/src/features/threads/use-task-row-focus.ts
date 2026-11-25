import type { ThreadTaskKey } from "@t3tools/contracts";
import { type ComponentRef, type RefObject, useCallback, useLayoutEffect, useRef } from "react";
import type { View } from "react-native";

type FocusElement = ComponentRef<typeof View>;

interface TaskFocusRow {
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
    readonly rowKey: ThreadTaskKey;
    readonly element: FocusElement;
    index: number;
  } | null>(null);

  const recover = useCallback(() => {
    const captured = cursor.current;
    if (captured === null || heading.current === null) return;
    const row = rows.current.get(captured.rowKey);
    if (row?.controls.some(({ element }) => element === captured.element)) {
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
    (neighbor ?? heading.current).focus();
  }, [heading]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks the mounted list order for keyboard focus recovery after a React commit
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

  const onKeyboardFocus = (rowKey: ThreadTaskKey, element: FocusElement | null) => {
    if (element !== null) {
      cursor.current = {
        rowKey,
        element,
        index: order.current.indexOf(rowKey),
      };
    }
  };

  const onKeyboardBlur = (element: FocusElement | null) => {
    if (cursor.current !== null && cursor.current.element === element) {
      cursor.current = null;
    }
  };

  return { mountRow, onKeyboardFocus, onKeyboardBlur };
}
