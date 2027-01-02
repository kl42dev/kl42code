import { mcpServerUrlProblem } from "@t3tools/shared/agentTools";

/**
 * Where T3 may send a configured header: HTTPS anywhere, plain HTTP only to localhost, 127.0.0.1
 * and [::1]. A URL with userinfo is refused, since fetch would turn it into another credential.
 * Checked again on the last hop, after every `${NAME}` reference is filled in.
 */
export const parseCredentialDestination = (text: string): URL | undefined =>
  !text.includes("${") && mcpServerUrlProblem(text) === null && URL.canParse(text)
    ? new URL(text)
    : undefined;
