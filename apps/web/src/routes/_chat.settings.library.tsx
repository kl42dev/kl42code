import { createFileRoute } from "@tanstack/react-router";

import { LibrarySettings } from "../components/settings/LibrarySettings";

export const Route = createFileRoute("/_chat/settings/library")({
  component: LibrarySettings,
});
