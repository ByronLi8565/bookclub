import { Effect } from "effect";
import { HttpApiBuilder } from "effect/unstable/httpapi";
import { BookclubHttp } from "../../shared/http/BookclubHttp.ts";
import { NotFound } from "../../shared/http/errors.ts";
import { backupAll, listBackups, pruneBackups, restoreFrom } from "../backup.ts";
import { withEnv } from "./io.ts";

export const AdminHandlers = HttpApiBuilder.group(BookclubHttp, "admin", (handlers) =>
  handlers
    .handle("backup", () => withEnv(backupAll))
    .handle("backups", () => Effect.map(withEnv(listBackups), (backups) => ({ backups })))
    .handle("prune", () => withEnv(pruneBackups))
    .handle("restore", ({ payload }) =>
      Effect.gen(function* () {
        const restored = yield* withEnv((env) => restoreFrom(env, payload.key));
        return restored ?? (yield* new NotFound({ error: "restore_failed", reason: "no_backup" }));
      }),
    ),
);
