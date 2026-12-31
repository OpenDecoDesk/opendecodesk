// Shared by nightly SQL, file inventories, updates and Website connection.
// The reader must first validate HTTP status and Cloudflare's success flag.
export async function verifyBackupDestination(read) {
  const managed = await read("domains/managed");
  if (managed?.enabled === true)
    throw Object.assign(new Error("Disable r2.dev on the backup bucket"), { code: "PUBLIC_BUCKET" });
  const custom = await read("domains/custom");
  if (custom?.domains?.length)
    throw Object.assign(new Error("Remove custom domains from the backup bucket"), { code: "PUBLIC_BUCKET" });
  if (managed?.enabled !== false || !Array.isArray(custom?.domains))
    throw new Error("Cannot verify backup bucket privacy");
}
