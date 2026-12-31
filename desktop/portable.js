// External backups never stage plaintext on the destination. Each object
// gets a fresh nonce, and only the encrypted index knows its original name.
// Authenticating the index binds every object to the same recovery envelope.
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { Writable } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { seal, open, readKey, readSealed, RECOVERY_FILE, secretsMark } = require("./recovery");

function destination(dataDir, folder) {
  const target = fs.realpathSync(folder);
  const rel = path.relative(fs.realpathSync(dataDir), target);
  if (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep))
    throw Error("Choose a folder outside the desktop data folder.");
  if (fs.lstatSync(folder).isSymbolicLink() || !fs.statSync(target).isDirectory())
    throw Error("Choose a real backup folder rather than a shortcut.");
  return target;
}

function keyFor(header, key) {
  return crypto.scryptSync(key, "OpenDecoDesk portable v1 " + header.salt, 32);
}
function aad(header) {
  return Buffer.from(JSON.stringify([header.portable, header.mark, header.salt, header.iv, header.tag, header.data]));
}
function safe(name) {
  if (!name || name === "." || name === ".." || /[\\/:\0]/.test(name))
    throw Error("Unsupported backup file name.");
}
async function pack(source, dir, key, files, prefix = "") {
  const entries = fs.readdirSync(source, { withFileTypes: true });
  entries.sort((a,b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  for (const entry of entries) {
    safe(entry.name);
    const file = path.join(source, entry.name), name = prefix + entry.name;
    if (entry.isDirectory()) {
      await pack(file, dir, key, files, name + "/");
      continue;
    }
    if (!entry.isFile()) throw Error("Cannot back up a link or special file: " + name);
    const iv = crypto.randomBytes(12), cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    const hash = crypto.createHash("sha256"), input = fs.createReadStream(file);
    input.on("data", chunk => hash.update(chunk));
    await pipeline(input, cipher, fs.createWriteStream(path.join(dir, files.length + ".bin"), { mode: 0o600, flags: "wx" }));
    const bytes = fs.statSync(file).size;
    if (bytes !== input.bytesRead) throw Error("File changed while backing up: " + name);
    files.push({ name, bytes, hash: hash.digest("hex"), iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64") });
  }
}

async function unpack(dir, header, recovery, output) {
  const secrets = open(header, recovery);
  if (!secrets || secretsMark(secrets) !== header.mark) throw Error("Check the recovery key for this encrypted backup.");
  const key = keyFor(header, recovery);
  let files;
  try {
    const d = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(header.indexIv,"base64"), { authTagLength: 16 });
    d.setAAD(aad(header));
    d.setAuthTag(Buffer.from(header.indexTag,"base64"));
    files = JSON.parse(Buffer.concat([d.update(Buffer.from(header.index,"base64")), d.final()]));
    if (!Array.isArray(files) || !files.some(f => /^d1\/.*\.sqlite$/.test(f.name))) throw Error();
  } catch { throw Error("The encrypted backup inventory is damaged. Choose another copy."); }
  for (const [i, record] of files.entries()) {
    const { name, bytes, hash, iv, tag } = record;
    name.split("/").forEach(safe);
    const file = path.join(dir, i + ".bin");
    try {
      const info = fs.lstatSync(file);
      if (!info.isFile() || info.size !== bytes) throw Error("unexpected length or file type");
      const d = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(iv,"base64"), { authTagLength: 16 });
      d.setAuthTag(Buffer.from(tag,"base64"));
      const digest = crypto.createHash("sha256");
      d.on("data", chunk => digest.update(chunk));
      const dest = output && path.join(output, name);
      if (dest) fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
      await pipeline(fs.createReadStream(file), d, dest ?
        fs.createWriteStream(dest, { mode: 0o600, flags: "wx" }) :
        new Writable({ write(chunk, encoding, cb) { cb(); } }));
      if (digest.digest("hex") !== hash) throw Error("checksum mismatch");
    } catch (e) {
      throw Error("Could not verify " + name + " (" + (e.code || e.message) + "). Check the drive or choose another copy.");
    }
  }
}

async function backup(dataDir, state, dest, secrets, rename) {
  const recovery = readKey(secrets?.RECOVERY_KEY);
  if (!recovery)
    throw Error("Open the desktop recovery key before making an encrypted backup.");
  const target = destination(dataDir, path.dirname(dest));
  const final = path.join(target, path.basename(dest));
  if (fs.existsSync(final)) throw Error("That backup already exists.");
  const dir = fs.mkdtempSync(final + ".partial-");
  try {
    const header = { ...seal(secrets, recovery), database: {}, portable: 1 };
    if (!open(header, recovery)) throw Error("Cannot verify the recovery key.");
    const key = keyFor(header, recovery), files = [];
    await pack(state, dir, key, files);
    const iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm", key, iv);
    c.setAAD(aad(header));
    header.index = Buffer.concat([c.update(JSON.stringify(files)), c.final()]).toString("base64");
    header.indexTag = c.getAuthTag().toString("base64");
    header.indexIv = iv.toString("base64");
    fs.writeFileSync(path.join(dir, RECOVERY_FILE), JSON.stringify(header), { flag: "wx", mode: 0o600 });
    await module.exports.unpack(dir, readSealed(dir).sealed, recovery);
    rename(dir, final);
    return final;
  } catch (e) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}
module.exports = { backup, unpack, destination };
