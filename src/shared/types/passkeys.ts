import * as Schema from "effect/Schema";

export const PasskeyInfo = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  createdAt: Schema.String,
});

export interface PasskeyInfo extends Schema.Schema.Type<typeof PasskeyInfo> {}
