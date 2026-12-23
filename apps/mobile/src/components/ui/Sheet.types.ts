import type { ReactNode } from "react";

export interface SheetProps {
  readonly title: string;
  readonly children: ReactNode;
  readonly detents?: number[] | undefined;
  readonly onClose: () => void;
  /** Blocks the close button and the swipe, such as while a submit is in flight. */
  readonly dismissDisabled?: boolean;
  /**
   * Intercepts header Close, iOS swipe/backdrop, and Android dialog Back without closing the
   * native FormSheet, so callers can confirm discard or step back inside the same sheet.
   */
  readonly onRequestClose?: (() => void) | undefined;
}
