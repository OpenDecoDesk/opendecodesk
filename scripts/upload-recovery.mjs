// Optional, explicit second step after a verified local recovery. A fresh bucket
// avoids writing into any existing site. Keep one source per destination.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { storage } from "./file-backup.mjs";

export async function uploadRecovery(dir, source, target, env = process.env, send = fetch, run = execFileSync) {
  const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token } = env;
  if (!dir || !source || !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(target || ""))
    throw new Error("Supply the recovery folder, source bucket and a new private bucket name");
  if (!/^[a-f0-9]{32}$/i.test(account || "") || !token || !env.AWS_ACCESS_KEY_ID || !env.AWS_SECRET_ACCESS_KEY)
    throw new Error("Set the Cloudflare account ID, API token and R2 S3 credentials for recovery");
  const inventory = JSON.parse(await readFile(resolve(dir, "inventory.json"), "utf8"));
  if (!inventory.sources.includes(source) || inventory.sources.includes(target) || target === (env.BACKUP_BUCKET || "opendecodesk-db-backups"))
    throw new Error("Choose a source from the inventory and a separate new bucket");
  const entries = inventory.entries.filter(e => e.source === source);
  if (!entries.length) throw new Error("No files for that source");
  // Check every file before creating anything. Never use the remote key as a path.
  for (const e of entries) {
    if (!/^[a-f0-9]{64}$/.test(e.version) || typeof e.key !== "string" || !e.key)
      throw new Error("Invalid inventory entry");
    const file = resolve(dir, e.version);
    const stat = await lstat(file);
    if (!stat.isFile() || stat.size !== e.size || createHash("sha256").update(await readFile(file)).digest("hex") !== e.digest)
      throw new Error("Recovered file failed verification");
  }
  const endpoint = "https://" + account + ".r2.cloudflarestorage.com";
  const options = { env: { ...env, AWS_REQUEST_CHECKSUM_CALCULATION: "when_required" }, stdio: ["ignore", "ignore", "inherit"] };
  delete options.env.CLOUDFLARE_API_TOKEN;
  run("aws", ["--version"], options);
  const url = "https://api.cloudflare.com/client/v4/accounts/" + account + "/r2/buckets";
  const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
  const before = await send(url + "/" + target, { headers, redirect: "error" });
  if (before.status !== 404) throw new Error("Could not confirm the destination is new");
  const created = await send(url, { method: "POST", headers, redirect: "error", body: JSON.stringify({ name: target }) });
  if (!created.ok || (await created.json()).result?.name !== target) throw new Error("Could not create recovery bucket");
  await storage({ ...env, BACKUP_BUCKET: target }, send).destination();
  for (const e of entries) {
    const http = e.http || {};
    const input = { Bucket: target, Key: e.key, IfNoneMatch: "*", Metadata: e.custom || {},
      ContentType: http.contentType, ContentDisposition: http.contentDisposition, ContentLanguage: http.contentLanguage,
      ContentEncoding: http.contentEncoding, CacheControl: http.cacheControl, Expires: http.cacheExpiry };
    run("aws", ["s3api", "put-object", "--region", "auto", "--endpoint-url", endpoint,
      "--cli-input-json", JSON.stringify(input), "--body", resolve(dir, e.version)], options);
  }
  return { bucket: target, uploaded: entries.length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [dir, source, target] = process.argv.slice(2);
  console.log(await uploadRecovery(dir, source, target));
}
