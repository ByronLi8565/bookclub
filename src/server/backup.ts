import { getAgentByName } from "agents";
import * as Record from "effect/Record";
import { canonicalEmail } from "../shared/email.ts";
import type { NoteState } from "../shared/notes/noteState.ts";
import type { Env } from "./env.ts";
import type { AuthState } from "./state/AuthAgent.ts";
import type { GroupState } from "./state/GroupAgent.ts";
import type { RegistryState } from "./state/GroupRegistry.ts";
import { REGISTRY_ID } from "./state/registryId.ts";
import { listObjects } from "./services/r2.ts";
import { selectStaleBackups } from "./backupRetention.ts";

// A full, self-contained snapshot of every Durable Object's state. Durable
// Objects are the only home for clubs, notes, memberships and user records, so
// this is the canonical thing to back up. Books live in R2 already.
export interface BackupSnapshot {
  version: 1;
  takenAt: string;
  registry: RegistryState;
  groups: Record<string, GroupState>;
  notes: Record<string, NoteState>;
  auth: Record<string, AuthState>;
}

const PREFIX = "snapshots/";
const LATEST_KEY = `${PREFIX}latest.json`;

// The registry maps slugs and public ids to group ids; the union of both is the
// set of all live groups.
function groupIdsFrom(registry: RegistryState): string[] {
  return [
    ...new Set([
      ...Object.values(registry.names ?? {}),
      ...Object.values(registry.publicIds ?? {}),
    ]),
  ];
}

async function readAll<A>(
  names: Iterable<string>,
  read: (name: string) => Promise<A>,
): Promise<Record<string, A>> {
  return Object.fromEntries(
    await Promise.all([...names].map(async (name) => [name, await read(name)] as const)),
  );
}

const counts = (snapshot: BackupSnapshot) => ({
  groups: Object.keys(snapshot.groups).length,
  notes: Object.keys(snapshot.notes).length,
  auth: Object.keys(snapshot.auth).length,
});

async function collectSnapshot(env: Env): Promise<BackupSnapshot> {
  const registry = await (await getAgentByName(env.GroupRegistry, REGISTRY_ID)).exportState();

  const states = await readAll(groupIdsFrom(registry), async (id) =>
    (await getAgentByName(env.GroupAgent, id)).exportState(),
  );
  const groups = Record.filter(states, (state) => state.groupId !== "");
  const notes = await readAll(Object.keys(groups), async (id) =>
    (await getAgentByName(env.NoteAgent, id)).exportState(),
  );
  const emails = Object.values(groups).flatMap((group) =>
    Object.values(group.members).map((member) => canonicalEmail(member.email)),
  );
  const auth = await readAll(new Set(emails), async (email) =>
    (await getAgentByName(env.AuthAgent, email)).exportState(),
  );

  return { version: 1, takenAt: new Date().toISOString(), registry, groups, notes, auth };
}

export async function backupAll(env: Env) {
  const snapshot = await collectSnapshot(env);
  const body = JSON.stringify(snapshot);
  const metadata = { httpMetadata: { contentType: "application/json" } };
  // Timestamped key for history; `latest.json` always points at the newest.
  const key = `${PREFIX}${snapshot.takenAt.replaceAll(":", "-")}.json`;
  await Promise.all([
    env.BACKUPS.put(key, body, metadata),
    env.BACKUPS.put(LATEST_KEY, body, metadata),
  ]);
  // Best-effort retention sweep; a prune failure must never fail the backup.
  let pruned = 0;
  try {
    pruned = (await pruneBackups(env)).deleted;
  } catch (error) {
    console.error("backup prune failed", error);
  }
  return { key, takenAt: snapshot.takenAt, ...counts(snapshot), pruned };
}

async function listSnapshotObjects(env: Env): Promise<R2Object[]> {
  return (await listObjects(env.BACKUPS, { prefix: PREFIX })).filter((o) => o.key !== LATEST_KEY);
}

export async function listBackups(env: Env) {
  return (await listSnapshotObjects(env))
    .map((o) => ({ key: o.key, size: o.size, uploaded: o.uploaded.toISOString() }))
    .toSorted((a, b) => b.key.localeCompare(a.key));
}

export async function pruneBackups(env: Env) {
  const objects = await listSnapshotObjects(env);
  const stale = selectStaleBackups(
    objects.map((o) => ({ key: o.key, uploaded: o.uploaded.getTime() })),
    Date.now(),
  );
  if (stale.length > 0) await env.BACKUPS.delete(stale);
  return { deleted: stale.length, kept: objects.length - stale.length };
}

// Writes a snapshot back into the Durable Objects. This overwrites current
// state for every key present in the snapshot, so callers must gate it.
// Resolves `null` when no snapshot has that key.
export async function restoreFrom(env: Env, key: string) {
  const object = await env.BACKUPS.get(key);
  if (!object) return null;
  // SAFETY: this R2 object is written only by backupAll using the BackupSnapshot schema.
  const snapshot = (await object.json()) as BackupSnapshot;

  await (await getAgentByName(env.GroupRegistry, REGISTRY_ID)).importState(snapshot.registry);
  await Promise.all([
    ...Object.entries(snapshot.groups).map(async ([id, state]) =>
      (await getAgentByName(env.GroupAgent, id)).importState(state),
    ),
    ...Object.entries(snapshot.notes).map(async ([id, state]) =>
      (await getAgentByName(env.NoteAgent, id)).importState(state),
    ),
    ...Object.entries(snapshot.auth).map(async ([email, state]) =>
      (await getAgentByName(env.AuthAgent, email)).importState(state),
    ),
  ]);

  return { key, takenAt: snapshot.takenAt, ...counts(snapshot) };
}
