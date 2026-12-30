// Snapshots production before new code ships, so a bad deploy can be rolled back through
// /admin/restore. A failure aborts the deploy unless PREDEPLOY_BACKUP_OPTIONAL=1.

const url = process.env.DEPLOY_BACKUP_URL ?? "https://bookclub.byron.land/admin/backup";
const token = process.env.ADMIN_API_TOKEN;
const optional = process.env.PREDEPLOY_BACKUP_OPTIONAL === "1";

function bail(message: string): never {
  console[optional ? "warn" : "error"](`[predeploy-backup] ${message}`);
  if (!optional) {
    console.error("[predeploy-backup] aborting deploy; set PREDEPLOY_BACKUP_OPTIONAL=1 to bypass");
  }
  process.exit(optional ? 0 : 1);
}

if (!token) bail("ADMIN_API_TOKEN not set; cannot take pre-deploy backup");

try {
  const res = await fetch(url, { method: "POST", headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) bail(`backup request failed: ${res.status} ${await res.text()}`);
  console.log("[predeploy-backup] ok", await res.json());
} catch (error) {
  bail(`backup request errored: ${String(error)}`);
}
