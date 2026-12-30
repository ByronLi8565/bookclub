import type { AuthAgent } from "./state/AuthAgent.ts";
import type { GroupAgent } from "./state/GroupAgent.ts";
import type { GroupRegistry } from "./state/GroupRegistry.ts";
import type { NoteAgent } from "./state/NoteAgent.ts";

export interface Env {
  NoteAgent: DurableObjectNamespace<NoteAgent>;
  AuthAgent: DurableObjectNamespace<AuthAgent>;
  GroupAgent: DurableObjectNamespace<GroupAgent>;
  GroupRegistry: DurableObjectNamespace<GroupRegistry>;
  BOOKS: R2Bucket;
  IMAGES: R2Bucket;
  BACKUPS: R2Bucket;
  SESSION_HMAC_SECRET: string;
  DEV_AUTH?: string;
  // The person allowed to use the admin endpoints. Empty allows nobody.
  ADMIN_EMAIL?: string;
  // Admin access for the pre-deploy backup. Empty disables it.
  ADMIN_API_TOKEN?: string;
  EMAIL?: SendEmail;
  EMAIL_FROM?: string;
  ASSETS: Fetcher;
}
