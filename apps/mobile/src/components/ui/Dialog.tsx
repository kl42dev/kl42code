import { msg } from "gt-react-native";
import { ActionSheetIOS, Alert } from "react-native";

import { m } from "../../i18n/messages";
import type {
  ChoiceDialogRequest,
  ConfirmDialogRequest,
  TextInputDialogRequest,
} from "./Dialog.types";

export type {
  ChoiceDialogOption,
  ChoiceDialogRequest,
  ConfirmDialogRequest,
  TextInputDialogRequest,
} from "./Dialog.types";

export function alert(...args: Parameters<typeof Alert.alert>): void {
  Alert.alert(...args);
}

export function confirm(request: ConfirmDialogRequest): void {
  Alert.alert(request.title, request.message, [
    { text: request.cancelText ?? m(msg("Cancel")), style: "cancel", onPress: request.onCancel },
    {
      text: request.confirmText,
      style: request.destructive ? "destructive" : "default",
      onPress: request.onConfirm,
    },
  ]);
}

export function prompt(request: TextInputDialogRequest): void {
  Alert.prompt(
    request.title,
    request.message,
    [
      { text: request.cancelText ?? m(msg("Cancel")), style: "cancel", onPress: request.onCancel },
      { text: request.confirmText, onPress: (value) => request.onConfirm(value ?? "") },
    ],
    "plain-text",
    request.initialValue,
  );
}

export function choose(request: ChoiceDialogRequest): void {
  const cancelLabel = request.cancelText ?? m(msg("Cancel"));
  const cancelButtonIndex = request.options.length;
  ActionSheetIOS.showActionSheetWithOptions(
    {
      title: request.title,
      ...(request.message ? { message: request.message } : {}),
      options: [...request.options.map((option) => option.label), cancelLabel],
      cancelButtonIndex,
    },
    (buttonIndex) => {
      if (buttonIndex === cancelButtonIndex) {
        request.onCancel?.();
        return;
      }
      request.options[buttonIndex]?.onSelect();
    },
  );
}

export function Host() {
  return null;
}
