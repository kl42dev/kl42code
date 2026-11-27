import { ProviderDriverKind } from "@t3tools/contracts";
import { defineProviderClient } from "@t3tools/provider-core/client";
import { PiDurableSettings } from "./settings.ts";

export const piDurableClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("piDurable"),
  label: "Pi Durable",
  hasDefaultInstance: false,
  featured: false,
  settingsSchema: PiDurableSettings,
  icon: {
    viewBox: "0 0 24 24",
    fill: { light: "#345681", dark: "#A5C7F1" },
    paths: [
      {
        d: "M4 5h16v3h-4v9c0 1 .5 1.5 2 1.5h1V21h-2c-3 0-4-1.4-4-4V8h-3v5c0 4-1 6.5-3 8H4v-2c2-1.5 3-3.5 3-6V8H4z",
      },
    ],
  },
});
