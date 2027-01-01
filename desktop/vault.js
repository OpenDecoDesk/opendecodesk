// Electron only. A failed keychain probe must never result in an unprotected
// configuration. The local passphrase is distinct from the portable backup key.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const prefix = "local-v1:";
const locked = "Unlock this computer's keychain and reopen OpenDecoDesk. The saved settings have not been replaced.";
function system(storage) {
  function available() {
    return storage.isEncryptionAvailable() && storage.getSelectedStorageBackend?.() !== "basic_text";
  }
  const api = {
    protect(text) {
      if (!available()) throw Error(locked);
      return storage.encryptString(text).toString("base64");
    },
    unprotect(value) {
      if (!available()) throw Error(locked);
      return storage.decryptString(Buffer.from(value,"base64"));
    }
  };
  try {
    const test = crypto.randomUUID();
    return api.unprotect(api.protect(test)) === test ? api : null;
  } catch { return null; }
}

function byPassword(text, salt) {
  const key = crypto.scryptSync(text, salt, 32, {N:32768, maxmem:64*1024*1024});
  return {
    protect(value) {
      const iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm",key,iv);
      const data = Buffer.concat([c.update(value,"utf8"),c.final()]);
      return prefix + Buffer.concat([salt,iv,c.getAuthTag(),data]).toString("base64");
    },
    unprotect(value) {
      const b = Buffer.from(value.slice(prefix.length),"base64");
      if (!value.startsWith(prefix) || !b.subarray(0,16).equals(salt)) throw Error(locked);
      const d = crypto.createDecipheriv("aes-256-gcm",key,b.subarray(16,28),{authTagLength:16});
      d.setAuthTag(b.subarray(28,44));
      return Buffer.concat([d.update(b.subarray(44)),d.final()]).toString("utf8");
    }
  };
}

async function selectVault(dataDir, storage, ask) {
  const os = system(storage);
  const values = [];
  for (const name of ["desktop.json","desktop-copy.json"]) {
    try {
      const settings = JSON.parse(fs.readFileSync(path.join(dataDir,name),"utf8"));
      if (typeof settings?.secretsProtected === "string") values.push(settings.secretsProtected);
    } catch (error) {
      if (!(error instanceof SyntaxError) && error.code !== "ENOENT") throw error;
    }
  }
  // Only unlock the fallback when it is still needed. After a successful
  // system migration the second copy may still be awaiting replacement.
  if (values.length && !values[0].startsWith(prefix)) {
    // A completed keychain write may have left a stale passphrase copy
    // after an interrupted migration. Never roll back when the OS is locked.
    if (!os) throw Error(locked);
    return os;
  }
  if (os && !values.length) return os;
  const saved = values.filter(v=>v.startsWith(prefix));
  if (!saved.length && values.length) throw Error(locked);
  const message = saved.length ? "Enter your local settings passphrase." :
    "The system keychain is unavailable. Create a local settings passphrase of at least 16 characters. Save it separately. You will need it at startup. No login required is disabled.";
  const password = await ask(message);
  if (!password) return null;
  if (!saved.length) {
    if (password.trim().length < 16) throw Error("Use at least 16 characters for your local settings passphrase.");
    const repeat = await ask("Enter the new settings passphrase again to confirm it.");
    if (!repeat) return null;
    if (repeat !== password) throw Error("The passphrases do not match. Reopen OpenDecoDesk to try again.");
  }
  // A damaged primary salt must not prevent opening the independent settings copy.
  let local;
  if (!saved.length) local = byPassword(password,crypto.randomBytes(16));
  for (const value of saved) {
    const bytes = Buffer.from(value.slice(prefix.length),"base64");
    if (bytes.length < 16 + 12 + 16) continue;
    const candidate = byPassword(password,bytes.subarray(0,16));
    try {
      const secrets = JSON.parse(candidate.unprotect(value));
      if (secrets && typeof secrets === "object" && !Array.isArray(secrets)) {
        local = candidate;
        break;
      }
    } catch { /* Try the next copy. */ }
  }
  if (!local) throw Error("The settings passphrase did not open either copy. Check it and reopen OpenDecoDesk.");
  return {
    protect: (os || local).protect,
    unprotect: value => value.startsWith(prefix) ? local.unprotect(value) : os ? os.unprotect(value) : local.unprotect(value),
    noAutoSignIn: !os,
    migrateVault: !!os
  };
}
module.exports = { selectVault };
