import { WsConnectErrorCode } from "@t3tools/contracts/wsConnectAuth";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class LocalAuthError extends Schema.TaggedError<
  LocalAuthError,
  { readonly brand: unique symbol }
>()("LocalAuthError", {
  code: Schema.Union([WsConnectErrorCode, Schema.Literal("bootstrap_already_completed")]),
  retryAfterSeconds: Schema.optionalKey(Schema.Number),
}) {
  override get message() {
    return "WS Connect identity request rejected";
  }
}

export class LocalAuthSystemError extends Schema.TaggedError<
  LocalAuthSystemError,
  { readonly brand: unique symbol }
>()("LocalAuthSystemError", { operation: Schema.String, cause: Schema.Defect() }) {
  override get message() {
    return "WS Connect identity operation failed";
  }
}

export type Failure = LocalAuthError | LocalAuthSystemError;

const isLocalAuthError = Schema.is(LocalAuthError);
const isLocalAuthSystemError = Schema.is(LocalAuthSystemError);

export const persisted =
  (operation: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.mapError((cause) =>
        isLocalAuthError(cause) || isLocalAuthSystemError(cause)
          ? cause
          : new LocalAuthSystemError({ operation, cause }),
      ),
    );
