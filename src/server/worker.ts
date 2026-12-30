import type { Env } from "./env.ts";
import { backupAll } from "./backup.ts";
import { bookclubHttpFallback } from "./http/live.ts";

export { NoteAgent } from "./state/NoteAgent.ts";
export { AuthAgent } from "./state/AuthAgent.ts";
export { GroupAgent } from "./state/GroupAgent.ts";
export { GroupRegistry } from "./state/GroupRegistry.ts";

export default {
  fetch: (request: Request, env: Env): Response | Promise<Response> =>
    bookclubHttpFallback.handler(request, env),
  // A rejection fails the cron run, which is where a missed backup shows.
  scheduled: async (_controller: ScheduledController, env: Env): Promise<void> => {
    console.log("scheduled backup ok", await backupAll(env));
  },
};
