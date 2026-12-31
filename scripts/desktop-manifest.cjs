// Run offline from a trusted checkout. Never put the private key in the
// repository, workflow, command line, release directory or desktop package.
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { ASSETS, MANIFEST, PUBLISHERS, releaseVersion, signatureInput, verifyPublisher } = require("../desktop/update.js");

async function processRelease(mode, version, dir, signingKey, publishers = PUBLISHERS) {
  if (!["sign","verify"].includes(mode) || !version || releaseVersion(version) !== version || !dir)
    throw Error("Specify sign or verify, the desktop version YYYY.MM.DD.NN and release directory.");
  if (!publishers.length) throw Error("Pin the publisher's public key in desktop/update.js first.");
  const target = path.join(dir,MANIFEST);
  const signatures = mode === "sign" ? {} : JSON.parse(fs.readFileSync(target,"utf8"));
  for (const name of Object.values(ASSETS)) {
    const hash = crypto.createHash("sha256");
    let size = 0;
    for await (const bytes of fs.createReadStream(path.join(dir,name))) {
      hash.update(bytes);
      size += bytes.length;
    }
    if (!size) throw Error("Empty package " + name);
    const info = { version, name, size, sha256:hash.digest("hex") };
    if (mode === "sign") signatures[name] = crypto.sign(null,signatureInput(info),signingKey).toString("base64");
    verifyPublisher(info,signatures,publishers);
  }
  if (mode === "sign") fs.writeFileSync(target,JSON.stringify(signatures,null,2),{flag:"wx"});
}
module.exports = { processRelease };
if (require.main === module) {
  const [mode, version, dir] = process.argv.slice(2);
  processRelease(mode,version,dir,mode==="sign"?fs.readFileSync(0):null)
    .then(()=>console.log("All three package signatures verified."))
    .catch(e=>{console.error(e.message);process.exitCode=1;});
}
