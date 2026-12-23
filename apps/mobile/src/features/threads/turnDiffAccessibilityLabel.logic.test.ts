import { getReactI18nCache } from "gt-react-native";
import { expect, it, vi } from "vite-plus/test";

import { DEFAULT_LOCALE } from "../../i18n/locales";
import { setActiveLocale } from "../../i18n/messages";
import german from "../../i18n/translations/de.json";
import { turnDiffAccessibilityLabel } from "./turnDiffAccessibilityLabel.logic";

it.each([
  { count: 1, folders: null, label: "Review 1 file changed" },
  { count: 201, folders: "Design, Docs", label: "Review 201 files changed in Design, Docs" },
])("names $count changed binary files without line totals", ({ count, folders, label }) => {
  expect(
    turnDiffAccessibilityLabel({ count, additions: 0, deletions: 0, allBinary: true }, folders),
  ).toBe(label);
});

it.each([
  { count: 1, label: "1 geänderte Datei in Design, Docs prüfen" },
  { count: 201, label: "201 geänderte Dateien in Design, Docs prüfen" },
])("announces $count changed binary files with the German folder list once", ({ count, label }) => {
  using _translation = vi
    .spyOn(getReactI18nCache(), "lookupTranslation")
    .mockReturnValueOnce(german["7179987b0ee83e0e"]);
  setActiveLocale("de");
  try {
    expect(
      turnDiffAccessibilityLabel(
        { count, additions: 0, deletions: 0, allBinary: true },
        "Design, Docs",
      ),
    ).toBe(label);
  } finally {
    setActiveLocale(DEFAULT_LOCALE);
  }
});
