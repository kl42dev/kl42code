import * as Schema from "effect/Schema";

export const SkillTreeIdentity = Schema.Struct({
  dev: Schema.BigInt,
  ino: Schema.BigInt,
  birthtimeNs: Schema.optionalKey(Schema.BigInt),
});
export type SkillTreeIdentity = typeof SkillTreeIdentity.Type;

export function pickSkillTreeIdentity({
  dev,
  ino,
  birthtimeNs,
}: SkillTreeIdentity): SkillTreeIdentity {
  return birthtimeNs === undefined ? { dev, ino } : { dev, ino, birthtimeNs };
}

// Once two observations match, keep a known birth time for the next comparison.
export function preferKnownIdentity<T extends { readonly birthtimeNs?: bigint | string }>(
  identity: T,
  fallback: T,
): T {
  return identity.birthtimeNs === undefined ? fallback : identity;
}

type ComparableIdentity<T> = {
  readonly dev: T;
  readonly ino: T | undefined;
  readonly birthtimeNs?: T;
};

export function sameIdentity<T extends bigint | string>(
  left: ComparableIdentity<T>,
  right: ComparableIdentity<T>,
): boolean {
  return (
    left.dev === right.dev &&
    left.ino !== undefined &&
    left.ino === right.ino &&
    (left.birthtimeNs === undefined ||
      right.birthtimeNs === undefined ||
      left.birthtimeNs === right.birthtimeNs)
  );
}
