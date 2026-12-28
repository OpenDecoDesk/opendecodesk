// Called with the desktop server stopped. The rehearsal and cutover run in a
// fresh copy of state/. The original stays untouched until cancel or promotion.
// A separate, portable recovery copy outlives either decision.
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID, createHash } = require("node:crypto");
const { FileStore, BUCKETS } = require("./files.js");
const { RECOVERY_FILE } = require("./recovery.js");

const marker = dir => path.join(dir, "hybrid-workspace.json");
const state = dir => path.join(dir, "state");
const backupPath = (dir, id) => path.join(dir, "backups", "before-hybrid-" + id);
const cachePaths = ["designs", ".meta/designs"].map(bucket => path.join("files", bucket, "guided-cache"));
function root(dir, id) {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) throw Error("Invalid hybrid workspace.");
  return path.join(dir, "hybrid-" + id);
}
function read(dir) {
  if (!fs.existsSync(marker(dir))) return null;
  const note = JSON.parse(fs.readFileSync(marker(dir), "utf8"));
  if (!note?.id || !note.backup?.verified) throw Error("The hybrid workspace record is incomplete. Keep both copies and recover the backup.");
  root(dir, note.id);
  return note;
}
function write(dir, note) {
  const tmp = marker(dir) + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(note), { mode: 0o600, flush: true });
  require("./server.js").renameFolder(tmp, marker(dir));
}
function status(dir) {
  const note = read(dir);
  if (!note) return { active: false };
  if (note.action !== "active") throw Error("Restart the program to finish switching hybrid workspaces.");
  return { active: true, id: note.id, backup: note.backup };
}
function noWorkspace(dir) {
  if (read(dir)) throw Error("Finish or cancel hybrid migration before changing the desktop installation.");
}
function workspacePath(dir, id) {
  if (!id || status(dir).id !== id) throw Error("This hybrid workspace is no longer current.");
  return state(dir);
}
// An intent is written before either rename. The source of each rename is
// unique to that transition, so a power cut cannot repeat a completed move.
function recoverWorkspace(dir) {
  const note = read(dir);
  if (!note) return { active: false };
  const base = root(dir, note.id), original = path.join(base, "original");
  const live = state(dir), next = path.join(base, "incoming"), old = path.join(base, "previous");
  if (["prepare", "reset", "cancel"].includes(note.action)) {
    const incoming = note.action === "cancel" ? original : next;
    const aside = note.action === "prepare" ? original : old;
    if (fs.existsSync(incoming)) {
      if (!fs.existsSync(aside)) require("./server.js").renameFolder(live, aside);
      require("./server.js").renameFolder(incoming, live);
    }
    if (!fs.existsSync(path.join(live, "d1")) || !fs.existsSync(aside)) throw Error("Hybrid workspace switch incomplete. Keep both database copies.");
    // A second crash during cleanup must not require an already discarded copy.
    write(dir, { ...note, action: note.action === "cancel" ? "cancelled" : "active" });
  } else if (!["active", "promote", "cancelled"].includes(note.action)) throw Error("Unrecognized hybrid workspace record.");
  if (["cancel", "cancelled", "promote"].includes(note.action)) {
    if (!fs.existsSync(path.join(live, "d1"))) throw Error("The desktop database is missing. Keep the recovery copy.");
    // Activated order attachments already have their permanent order-files/
    // keys. Do not carry their practice copies into every future backup.
    if (note.action === "promote") for (const part of cachePaths)
      fs.rmSync(path.join(live, part), { recursive: true, force: true });
    fs.rmSync(base, { recursive: true, force: true });
    fs.unlinkSync(marker(dir));
  } else {
    if (!fs.existsSync(path.join(original, "d1")) || !fs.existsSync(path.join(live, "d1")))
      throw Error("A hybrid workspace is missing. Restore the pre-migration recovery copy.");
    fs.rmSync(old, { recursive: true, force: true });
  }
  return status(dir);
}

async function digest(file) {
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}
async function verifyFiles(source, target) {
  let total = 0;
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const a = path.join(source, entry.name), b = path.join(target, entry.name);
    if (entry.isDirectory()) total += await verifyFiles(a, b);
    else {
      if (!entry.isFile() || !fs.lstatSync(b).isFile() || await digest(a) !== await digest(b))
        throw Error("The recovery copy does not match the desktop files. Make another backup.");
      total += fs.statSync(a).size;
    }
  }
  return total;
}
async function prepareWorkspace(dir, opts = {}) {
  noWorkspace(dir);
  const { copyState, recoveryKey, openWithKey, checkDatabase, withDatabase_ } = require("./server.js");
  // Check again after stopping. A second window may have cancelled the
  // approval while the first still displayed a button to begin practice.
  const approved = await withDatabase_(state(dir), DB => DB.prepare(`
    SELECT 1 AS ok FROM exchange_pair p JOIN exchange_links a
      ON a.kind='guidedApproval' AND a.remote='current'
    WHERE p.side='desktop' AND p.peer IS NULL AND p.revoked=0
      AND json_extract(a.local,'$.identity.workspace')=p.workspace
      AND json_extract(a.local,'$.identity.publicKey')=p.publicMaterial
      AND COALESCE(json_extract(a.local,'$.rollbackPending'),0)=0
      AND json_extract(a.local,'$.redeemed')=1 AND json_extract(a.local,'$.expires')>?
      AND COALESCE(json_extract(a.local,'$.revoked'),0)=0
  `).bind(Date.now()).first());
  if (!approved) throw Error("Refresh the web approval before starting the practice import.");
  const id = randomUUID(), base = root(dir, id), dest = backupPath(dir, id), next = path.join(base, "incoming");
  const at = new Date().toISOString();
  const key = recoveryKey(dir, opts)?.key;
  if (!key || !copyState(dir, dest, opts)) throw Error("Set up the desktop recovery key before migration.");
  let note;
  try {
    if (!openWithKey(dest, key).secrets) throw Error("The recovery key did not open the backup.");
    const bytes = await verifyFiles(state(dir), dest) + fs.statSync(path.join(dest, RECOVERY_FILE)).size;
    fs.mkdirSync(base, { mode: 0o700 });
    // Check the database on a copy. Opening a backup in SQLite can change
    // files covered by its recovery manifest.
    fs.cpSync(dest, next, { recursive: true, filter: p => p !== path.join(dest, RECOVERY_FILE) });
    const problem = await checkDatabase(next);
    if (problem) throw Error(problem);
    note = { id, action: "prepare", backup: { at, bytes, coverage: "database+files", verified: true } };
  } catch (error) {
    fs.rmSync(base, { recursive: true, force: true });
    throw error;
  }
  write(dir, note);
  return recoverWorkspace(dir);
}
async function withWorkspace(dir, id, callback) {
  const pathToState = workspacePath(dir, id);
  const store = new FileStore(path.join(pathToState, "files"));
  const env = { EDITION: "desktop", HYBRID_WORKSPACE: JSON.stringify(status(dir)) };
  for (const bucket of BUCKETS) {
    env[bucket.toUpperCase()] = Object.fromEntries(["put", "get", "head", "list", "delete"]
      .map(method => [method, async (...args) => store[method](bucket, ...args)]));
  }
  return require("./server.js").withDatabase_(pathToState, DB => callback({ ...env, DB }));
}
async function changeWorkspace(dir, action, opts = {}) {
  if (action === "status") return status(dir);
  if (action === "prepare") return prepareWorkspace(dir, opts);
  const expected = { reset: "rehearsed", promote: "activated", cancel: "discarding" }[action];
  const note = read(dir);
  if (!note || typeof expected !== "string") throw Error("Choose a current migration action.");
  const row = await withWorkspace(dir, note.id, ({ DB }) => DB.prepare(
    "SELECT local,revision FROM exchange_links WHERE kind='guided' AND remote='state'").first());
  const guided = row && JSON.parse(row.local);
  if (guided?.phase !== expected) throw Error("This migration has changed. Refresh its status before continuing.");
  if (action === "cancel") {
    // Persist the pending web cancellation in the copy that will boot even
    // if power is lost between the two renames or before the web replies.
    await require("./server.js").withDatabase_(path.join(root(dir, note.id), "original"), DB =>
      DB.prepare("UPDATE exchange_links SET local=json_set(local,'$.rollbackPending',1) WHERE kind='guidedApproval' AND remote='current'").run());
  }
  if (action === "promote") {
    const { copyState, openWithKey, recoveryKey, renameFolder } = require("./server.js");
    const destination = path.join(dir, "backups", "after-hybrid-" + note.id);
    const temp = destination + ".checking";
    const key = recoveryKey(dir, opts)?.key;
    // Activation is confirmed. The artwork cache is disposable at this point.
    for (const part of cachePaths) fs.rmSync(path.join(state(dir), part), { recursive: true, force: true });
    fs.rmSync(temp, { recursive: true, force: true });
    try {
      if (!key || !copyState(dir, temp, opts) || !openWithKey(temp, key).secrets)
        throw Error("The connected desktop backup could not be opened.");
      await verifyFiles(state(dir), temp);
      if (fs.existsSync(destination)) renameFolder(temp, destination + "-" + randomUUID());
      else renameFolder(temp, destination);
    } finally { fs.rmSync(temp, { recursive: true, force: true }); }
  }
  if (action === "reset") {
    if (guided.automatic && guided.finishApproved !== true) throw Error("Confirm Finish connection before pausing sales.");
    if (!guided.automatic && (guided.reviewed < guided.reviewPages || (guided.totalDifferences?.length && !guided.confirmedTotals)))
      throw Error("Review and confirm all practice differences before continuing.");
    const base = root(dir, note.id), next = path.join(base, "incoming");
    const { recoveryKey, openWithKey, withDatabase_ } = require("./server.js");
    const dest = backupPath(dir, note.id), key = recoveryKey(dir, opts)?.key;
    // Recheck the separate recovery copy before opening the cutover workspace.
    // The owner may have moved it, or a disk may have failed during practice.
    try {
      const size = await verifyFiles(path.join(base, "original"), dest) + fs.statSync(path.join(dest, RECOVERY_FILE)).size;
      if (!key || size !== note.backup.bytes || !openWithKey(dest, key).secrets) throw Error("Invalid recovery copy");
    } catch {
      throw Error("The desktop recovery copy could not be verified. Put it back or cancel and prepare a new backup.");
    }
    fs.rmSync(next, { recursive: true, force: true });
    fs.cpSync(path.join(base, "original"), next, { recursive: true });
    // Only pre-staged files and their content metadata survive rehearsal.
    for (const part of cachePaths) {
      if (fs.existsSync(path.join(state(dir), part)))
        fs.cpSync(path.join(state(dir), part), path.join(next, part), { recursive: true });
    }
    await withDatabase_(next, DB => DB.prepare(
      "INSERT INTO exchange_links(kind, remote, local, revision) VALUES('guided','state',?,?) ON CONFLICT(kind,remote) DO UPDATE SET local=excluded.local,revision=excluded.revision"
    ).bind(JSON.stringify({ ...guided, phase: "ready" }), row.revision).run());
  }
  write(dir, { ...note, action });
  return recoverWorkspace(dir);
}
async function discardWorkspace(dir, id) {
  workspacePath(dir, id);
  return changeWorkspace(dir, "cancel");
}

module.exports = { prepareWorkspace, changeWorkspace, recoverWorkspace, discardWorkspace, withWorkspace, workspacePath, status, noWorkspace, verifyFiles };
