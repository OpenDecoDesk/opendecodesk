// The recovery key: what opens a backup's passwords on another computer.
//
// Every stored password is keyed with secrets that live in desktop.json, encrypted by this computer's keychain, and a
// backup never holds them readable. So a backup used to open only on the computer it was made on. Now each program has
// one recovery key, shown to print or save (File → Recovery key…), and every backup carries those secrets sealed with
// it (recovery.json beside the database). Restoring on another computer asks for the key; the usual passwords then work.
//
//   The key      25 letters and digits (125 random bits), no 0/O or 1/I/L mix-ups: Crockford's base 32.
//   The seal     AES-256-GCM under scrypt(key, a new salt each time). Without the key it opens nothing.
//   `mark`       says whether a backup's secrets are the ones this computer has (then no key is needed). It is an HMAC
//                keyed with those secrets, so it tells nothing about them.
//   `database`   the SHA-256 of each database file, so a backup that lost part of one is noticed. The latest changes sit
//                in a journal beside the database (-wal): with its end missing, SQLite opens the data as it was
//                earlier, and says nothing.
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const RECOVERY_FILE = "recovery.json";
// The secrets the stored passwords and the database depend on (server.js makeSecrets). The mailbox's password, the
// Shippo key and "No login required" are not among them: they are typed again on another computer.
const SEALED_SECRETS = ["PASSWORD_PEPPER", "PROXY_ADMIN_PASSPHRASE", "VENDOR_CREDENTIALS_KEY", "SIGNING_SECRET"];
const LETTERS = "0123456789ABCDEFGHJKMNPQRSTVWXYZ", KEY_LENGTH = 25, AAD = Buffer.from("opendecodesk-recovery-v1");

const newRecoveryKey = () => [...crypto.randomBytes(KEY_LENGTH)].map((b) => LETTERS[b & 31]).join("");
const showKey = (key) => String(key).match(/.{1,5}/g).join("-");
// What somebody typed or pasted → the key, or "" when it can't be one (a character missing, say).
function readKey(text) {
  // Dashes of every kind and invisible spaces come along when a key is copied out of a document or an email.
  const s = String(text == null ? "" : text).toUpperCase().replace(/[\s\-\u2010-\u2015\u2212\u00AD\u200B-\u200F\u2060_.]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
  return s.length === KEY_LENGTH && [...s].every((c) => LETTERS.includes(c)) ? s : "";
}
const keyMark = (key) => crypto.createHash("sha256").update("odd-recovery-key-v1:" + key).digest("hex").slice(0, 16);
const secretsMark = (secrets) => crypto.createHmac("sha256", String(secrets.PROXY_ADMIN_PASSPHRASE))
  .update("odd-backup-secrets-v1:" + JSON.stringify([secrets.PASSWORD_PEPPER || "", secrets.VENDOR_CREDENTIALS_KEY || ""])).digest("hex");
const stretch = (key, salt) => crypto.scryptSync(key, salt, 32);

function seal(secrets, key) {
  const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", stretch(key, salt), iv);
  c.setAAD(AAD);
  const data = Buffer.concat([c.update(JSON.stringify(Object.fromEntries(SEALED_SECRETS.map((k) => [k, secrets[k]]))), "utf8"), c.final()]);
  return { v: 1, about: "The sign-in secrets of this OpenDecoDesk backup, sealed. They open with the recovery key: File → Recovery key… in the program that made it.",
    mark: secretsMark(secrets), salt: salt.toString("base64"), iv: iv.toString("base64"), tag: c.getAuthTag().toString("base64"), data: data.toString("base64") };
}
// → the secrets, or null when the key doesn't open them (or the file was changed).
function open(sealed, key) {
  try {
    const at = (k) => Buffer.from(String(sealed[k]), "base64");
    if (at("tag").length !== 16) return null;
    const d = crypto.createDecipheriv("aes-256-gcm", stretch(key, at("salt")), at("iv"), { authTagLength: 16 });
    d.setAAD(AAD); d.setAuthTag(at("tag"));
    const all = JSON.parse(Buffer.concat([d.update(at("data")), d.final()]).toString("utf8"));
    return SEALED_SECRETS.every((k) => typeof all[k] === "string" && all[k]) ? Object.fromEntries(SEALED_SECRETS.map((k) => [k, all[k]])) : null;
  } catch (e) { return null; }
}

function sha256Of(file) {
  const h = crypto.createHash("sha256"), piece = Buffer.alloc(1 << 20), f = fs.openSync(file, "r");
  try { for (let n; (n = fs.readSync(f, piece, 0, piece.length, null)) > 0;) h.update(piece.subarray(0, n)); }
  finally { fs.closeSync(f); }
  return h.digest("hex");
}
// macOS writes a "._name" beside every file it copies to a USB stick: not the program's, and never part of the data.
const isMacSidecar = (name) => path.basename(String(name)).startsWith("._");
// { "miniflare-D1DatabaseObject/….sqlite": sha256 } for a state folder's database. -shm is left out: SQLite makes it again.
function databaseSums(dir) {
  const d1 = path.join(dir, "d1"), out = {};
  if (!fs.existsSync(d1)) return out;
  for (const name of fs.readdirSync(d1, { recursive: true }).map(String).sort()) {
    if (/\.sqlite(-wal)?$/.test(name) && !isMacSidecar(name) && fs.statSync(path.join(d1, name)).isFile()) out[name.split(path.sep).join("/")] = sha256Of(path.join(d1, name));
  }
  return out;
}
const canSeal = (secrets) => !!secrets && !!readKey(secrets.RECOVERY_KEY) && SEALED_SECRETS.every((k) => secrets[k]);
// Puts the sealed secrets into a backup's folder. False when these secrets have no recovery key yet.
function sealInto(dir, secrets, key = secrets && secrets.RECOVERY_KEY) {
  if (!canSeal({ ...secrets, RECOVERY_KEY: key })) return false;
  fs.writeFileSync(path.join(dir, RECOVERY_FILE), JSON.stringify({ ...seal(secrets, key), database: databaseSums(dir) }, null, 2), { mode: 0o600 });
  return true;
}
// A backup's recovery.json: { sealed } — null when it has none (made before there was a recovery key) — or { wrong } when
// there is one that can't be used: "damaged", or "newer" (a later version of the program wrote it).
function readSealed(dir) {
  const file = path.join(dir, RECOVERY_FILE);
  if (!fs.existsSync(file)) return { sealed: null, wrong: "" };
  try {
    const s = JSON.parse(fs.readFileSync(file, "utf8"));
    if (s && s.v === 1 && ["mark", "salt", "iv", "tag", "data"].every((k) => typeof s[k] === "string" && s[k]) && s.database && typeof s.database === "object") return { sealed: s, wrong: "" };
    if (s && Number(s.v) > 1) return { sealed: null, wrong: "newer" };
  } catch (e) { /* damaged */ }
  return { sealed: null, wrong: "damaged" };
}
const sealedIn = (dir) => readSealed(dir).sealed;

// The page that is printed or saved. No script in it, and nothing it loads.
const recoveryPage = (key, date) => `<!DOCTYPE html><html><head><meta charset="utf-8"><title>OpenDecoDesk recovery key</title></head>
<body style="font-family:Helvetica,Arial,sans-serif;color:#111;line-height:1.5;">
<h1 style="font-size:22px;">OpenDecoDesk recovery key</h1>
<p style="font-family:Menlo,Consolas,monospace;font-size:24px;font-weight:700;border:2px solid #111;padding:16px;text-align:center;">${showKey(key)}</p>
<p>You need this key to open a backup on another computer. There, choose File → Restore a backup…, type the key, and sign in with your usual password.</p>
<p>This key opens the backups this program makes until it gets another one. Keep it somewhere safe, apart from the backups: anyone with a backup and this key can sign in to its data if they know a password, and can read the logins saved for suppliers.</p>
<p style="color:#555;">OpenDecoDesk, ${date}</p></body></html>`;

module.exports = { RECOVERY_FILE, SEALED_SECRETS, newRecoveryKey, showKey, readKey, keyMark, secretsMark, seal, open, databaseSums, isMacSidecar, sealInto, readSealed, sealedIn, recoveryPage };
