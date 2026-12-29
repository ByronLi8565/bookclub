import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/unstable/httpapi";
import { BadRequest, Forbidden, InternalError, NotFound } from "./errors.ts";
import { Administration } from "./middleware.ts";

const RestoreResult = Schema.Struct({
  key: Schema.String,
  takenAt: Schema.String,
  groups: Schema.Number,
  notes: Schema.Number,
  auth: Schema.Number,
});
const BackupResult = Schema.Struct({ ...RestoreResult.fields, pruned: Schema.Number });

export const AdminHttp = HttpApiGroup.make("admin")
  .add(
    HttpApiEndpoint.post("backup", "/admin/backup", {
      success: BackupResult,
      error: [Forbidden, InternalError],
    }),
    HttpApiEndpoint.get("backups", "/admin/backups", {
      success: Schema.Struct({
        backups: Schema.Array(
          Schema.Struct({ key: Schema.String, size: Schema.Number, uploaded: Schema.String }),
        ),
      }),
      error: [Forbidden, InternalError],
    }),
    HttpApiEndpoint.post("prune", "/admin/prune", {
      success: Schema.Struct({ deleted: Schema.Number, kept: Schema.Number }),
      error: [Forbidden, InternalError],
    }),
    HttpApiEndpoint.post("restore", "/admin/restore", {
      payload: Schema.Struct({ key: Schema.String }),
      success: RestoreResult,
      error: [Forbidden, BadRequest, NotFound, InternalError],
    }),
  )
  .middleware(Administration);
