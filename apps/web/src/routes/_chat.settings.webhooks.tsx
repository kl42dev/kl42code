import { createFileRoute } from "@tanstack/react-router";

import { WebhooksSettings } from "../components/settings/WebhooksSettings";

export const Route = createFileRoute("/_chat/settings/webhooks")({
  component: WebhooksSettings,
});
