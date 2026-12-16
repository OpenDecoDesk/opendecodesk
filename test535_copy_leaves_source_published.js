const fs = require("fs");
const { createD1 } = require("./testlib/d1-shim.js");
const { ok } = require("./testlib/check");

// Copy from another shop writes to the destination shop only: the shop copied from keeps its "✓ Published" (no
// "Publish changes" / "Discard changes…" in its shop bar), and only the destination has unpublished changes.
// Versions are copied together here, the case that writes the most. Invented shops and products only.
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");
const L = new Function(strip(read("functions/_lib/db.js")) + "\nreturn { createProduct, copyProductsFromOrg, publishShop, getPublishState, getProductsByOrg };")();

(async () => {
  const d1 = await createD1();
  d1._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort()) d1.execFile(read("migrations/" + f));
  d1._raw.exec(`INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt, ready) VALUES ('club','club','Example Club','t','t',1), ('team','team','Example Team','t','t',1);`);
  const tee = { type: "shirt", sub: "", name: "Club Tee", pricingMode: "flat", flatPrice: 20, visible: true, versionGroup: "tee" };
  await L.createProduct(d1, "club", { ...tee, productId: "tee", versionLabel: "Short sleeve", sortOrder: 10 });
  await L.createProduct(d1, "club", { ...tee, productId: "tee-ls", versionLabel: "Long sleeve", sortOrder: 20 });
  await L.createProduct(d1, "team", { type: "cap", sub: "", name: "Team Cap", productId: "cap", pricingMode: "flat", flatPrice: 15, visible: true });
  await L.publishShop(d1, "club"); await L.publishShop(d1, "team");
  await L.copyProductsFromOrg(d1, "club", "team", ["tee", "tee-ls"].map(id => ({ fromProductId: id, productId: "copy-" + id, name: "Copy", sub: "", type: "shirt", visible: false })));
  const st = await L.getPublishState(d1);
  ok("the shop copied from is still published as it is", st.club.state === "current");
  ok("the destination has unpublished changes, the two copies", st.team.state === "changed" && st.team.changedProducts.slice().sort().join() === "copy-tee,copy-tee-ls");
})().catch((e) => { console.error(e); process.exitCode = 1; });
