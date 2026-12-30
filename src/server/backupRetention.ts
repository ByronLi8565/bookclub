const DAY_MS = 24 * 60 * 60 * 1000;

/** Past the first day, each tier keeps the newest snapshot of every bucket. */
const TIERS = [
  { maxAge: 7 * DAY_MS, bucketMs: DAY_MS },
  { maxAge: 30 * DAY_MS, bucketMs: 7 * DAY_MS },
];

export interface RetainableBackup {
  key: string;
  uploaded: number;
}

/** The snapshots to delete: all from the last 24h stay, then one a day for a week, one a
 *  week for a month, and nothing older. */
export function selectStaleBackups(backups: RetainableBackup[], now: number): string[] {
  const newestFirst = backups.toSorted((a, b) => b.uploaded - a.uploaded);
  const kept = new Set<string>();
  const stale: string[] = [];

  for (const backup of newestFirst) {
    const age = now - backup.uploaded;
    if (age < DAY_MS) continue;
    const tier = TIERS.find(({ maxAge }) => age < maxAge);
    const bucket = tier && `${tier.bucketMs}:${Math.floor(backup.uploaded / tier.bucketMs)}`;
    if (bucket === undefined || kept.has(bucket)) stale.push(backup.key);
    else kept.add(bucket);
  }
  return stale;
}
