import { Schema } from "effect";

/** By tag alone: `m()` already checked the payload. */
export const tagGuard = <
  const Members extends ReadonlyArray<Schema.Top & { readonly Type: { readonly _tag: string } }>,
>(
  union: Schema.Union<Members>,
) => {
  const tags: ReadonlySet<string> = new Set(union.pipe(Schema.toTaggedUnion("_tag")).discriminants);
  return (message: { readonly _tag: string }): message is Members[number]["Type"] =>
    tags.has(message._tag);
};
