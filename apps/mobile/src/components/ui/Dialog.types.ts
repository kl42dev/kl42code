export type ConfirmDialogRequest = {
  readonly title: string;
  readonly message?: string;
  readonly cancelText?: string;
  readonly confirmText: string;
  readonly destructive?: boolean;
  readonly onConfirm: () => void;
  readonly onCancel?: () => void;
};

export type TextInputDialogRequest = {
  readonly title: string;
  readonly message?: string;
  readonly placeholder?: string;
  readonly initialValue: string;
  readonly cancelText?: string;
  readonly confirmText: string;
  readonly onConfirm: (value: string) => void;
  readonly onCancel?: () => void;
};

export type ChoiceDialogOption = {
  readonly id?: string;
  readonly label: string;
  readonly onSelect: () => void;
};

export type ChoiceDialogRequest = {
  readonly title: string;
  readonly message?: string;
  readonly options: ReadonlyArray<ChoiceDialogOption>;
  readonly cancelText?: string;
  readonly onCancel?: () => void;
};
