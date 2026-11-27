import * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";

import type * as LocalAuth from "./LocalAuth.ts";

export const activateTestUser = Effect.fn("wsConnect.test.activateUser")(function* (
  auth: LocalAuth.LocalAuth["Service"],
  admin: Redacted.Redacted<string>,
  input: { username: string; password: Redacted.Redacted<string> },
) {
  const { code } = yield* auth.issueInvitation(admin, {
    purpose: "activate",
    username: input.username,
  });
  const { ticket } = yield* auth.redeemInvitation(code);
  return yield* auth.completeActivation(ticket, input.password);
});
