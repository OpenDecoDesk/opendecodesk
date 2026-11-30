const fs = require("fs");
const { storefrontPage } = require("./testlib/storefront-page");
const { JSDOM, ResourceLoader } = require("jsdom");

// The older hand-built windows (.admin-pass-overlay) behave like the shared one (inventoryModal_): a ✕ in the corner,
// Escape closes, and once something was typed ✕ / Escape ask "Discard changes?" first (Cancel is the window's own
// answer and doesn't ask). The temporary password asks before ✕ / Escape throw it away uncopied. Voiding an order is
// the shared question window. The form windows of the shared kind pass guard: true. And the edit pages with one Save
// (Package sizes, Brand rules, Shop rate, the shop setup wizard) ask before leaving with unsaved changes.

const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const ok = (d, v) => console.log(d + ":", !!v);
const tick = (ms) => new Promise(r => setTimeout(r, ms || 5));
(async () => {
  const adminJs = read("public/admin.js"), indexHtml = storefrontPage();
  class L extends ResourceLoader { fetch(url, o){ if (url.includes("/admin.js")) return Promise.resolve(Buffer.from(adminJs)); return Promise.resolve(Buffer.from("")); } }
  const sent = [];
  const answers = {
    getBoxPresets: { status: "ok", presets: [{ key: "small", name: "Small", length: 10, width: 8, height: 4, packingCost: 0.5 }] },
    setBoxPresets: { status: "ok" },
    getBrandRules: { status: "ok", rules: { largeQty: 48, concerns: ["One concern"], brands: [], priceRule: null, brandPrices: [] } },
    updateBrandRules: { status: "ok", rules: { largeQty: 50, concerns: ["One concern"], brands: [], priceRule: null, brandPrices: [] } },
    listProductCategories: { status: "ok", categories: [] },
  };
  const dom = new JSDOM(indexHtml, { runScripts: "dangerously", resources: new L(), url: "https://admin.example.com/", pretendToBeVisual: true,
    beforeParse(win){ win.scrollTo = () => {}; win.fetch = async (url, init) => {
      let body = {}; try { body = JSON.parse((init && init.body) || "{}"); } catch (e) {}
      sent.push(body);
      const a = answers[body.action] || { status: "error", message: "n/a" };
      return { ok: a.status !== "error", status: a.status === "error" ? 400 : 200, json: async () => a };
    }; } });
  const w = dom.window, d = w.document;
  await tick(150);
  await w.loadAdminScript();
  w.eval(`adminKey = "cookie";`);
  const wait = async (fn) => { for (let i = 0; i < 300 && !fn(); i++) await tick(10); return !!fn(); };
  const question = () => d.querySelector(".confirm-modal");
  const esc = () => d.activeElement.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  const type = (el, v) => { el.value = v; el.dispatchEvent(new w.Event("input", { bubbles: true })); };

  console.log("=== Tracking number (a hand-built window) ===");
  let got = "pending";
  w.showTrackingModal("Add tracking — ORD-1").then(v => { got = v; });
  let ov = d.querySelector(".admin-pass-overlay");
  const x = ov.querySelector("[data-modal-close]");
  ok("it has a ✕ close button, labelled Close, inside its box", !!x && x.getAttribute("aria-label") === "Close" && x.textContent === "✕" && ov.firstElementChild.contains(x));
  ok("…focus starts on the field, not the ✕", d.activeElement === ov.querySelector(".tracking-input"));
  ok("…its Cancel is the shared secondary button, before the primary on the right", (() => { const c = ov.querySelector(".admin-pass-cancel"); return c.classList.contains("admin-btn") && c.classList.contains("admin-btn-secondary") && c.nextElementSibling === ov.querySelector(".admin-pass-submit"); })());
  x.click(); await tick(20);
  ok("✕ with nothing typed closes at once, answering cancelled", !ov.isConnected && got === undefined && !question());
  got = "pending";
  w.showTrackingModal("Add tracking — ORD-1").then(v => { got = v; });
  ov = d.querySelector(".admin-pass-overlay");
  type(ov.querySelector(".tracking-input"), "1Z999");
  esc(); await tick(20);
  ok("Escape after typing asks “Discard changes?” first", !!question() && /^Discard changes\?/.test(question().dataset.message) && ov.isConnected && got === "pending");
  ok("…the question's buttons: Keep editing / Discard", question().querySelector("#cmCancel").textContent === "Keep editing" && question().querySelector("#cmOk").textContent === "Discard");
  question().querySelector("#cmCancel").click(); await tick(20);
  ok("Keep editing leaves the window open, with what was typed", !question() && ov.isConnected && ov.querySelector(".tracking-input").value === "1Z999" && got === "pending");
  ov.querySelector("[data-modal-close]").click(); await tick(20);
  ok("✕ after typing asks too", !!question() && ov.isConnected);
  question().querySelector("#cmOk").click(); await tick(20);
  ok("…Discard closes the window, answering cancelled", !question() && !ov.isConnected && got === undefined);
  got = "pending";
  w.showTrackingModal("Add tracking — ORD-1").then(v => { got = v; });
  ov = d.querySelector(".admin-pass-overlay");
  type(ov.querySelector(".tracking-input"), "1Z999");
  ov.querySelector(".admin-pass-cancel").click(); await tick(20);
  ok("Cancel is the window's own answer: it closes without asking", !question() && !ov.isConnected && got === undefined);

  console.log("\n=== The other hand-built windows ===");
  { let r = "pending"; w.showBlankOrderModal("Blank ordered").then(v => { r = v; });
    const o = d.querySelector(".admin-pass-overlay");
    ok("Blank ordered: a ✕", !!o.querySelector("[data-modal-close]"));
    type(o.querySelector("#blankVendorOrderId"), "PO-1"); esc(); await tick(20);
    ok("…asks before discarding a typed supplier order #", !!question() && o.isConnected);
    question().querySelector("#cmOk").click(); await tick(20);
    ok("…and Discard closes it (null)", !o.isConnected && r === null); }
  { let r = "pending"; w.showEditCustomerModal([{ orderId: "ORD-2", customerName: "Pat Example", contact: "pat@example.com", shippingAddress: {} }]).then(v => { r = v; });
    const o = d.querySelector(".admin-pass-overlay");
    ok("Edit customer info: a ✕", !!o.querySelector("[data-modal-close]"));
    esc(); await tick(20);
    ok("…Escape with nothing changed closes without asking", !question() && !o.isConnected && r === null); }
  { let r = "pending"; w.showBlankShippedModal("Blank shipped", [{ orderId: "ORD-3", items: [{ sheetRow: 1, name: "Tee", size: "M", qty: 1 }] }]).then(v => { r = v; });
    const o = d.querySelector(".admin-pass-overlay");
    o.querySelector("#bsAdd").click(); esc(); await tick(20);
    ok("Blank shipped: a shipment added with its button counts as a change — Escape asks", !!question() && o.isConnected);
    question().querySelector("#cmOk").click(); await tick(20);
    ok("…Discard closes it", !o.isConnected && r === null); }
  { let r = "pending"; w.promptAdminPassphrase().then(v => { r = v; });
    const o = d.querySelector(".admin-pass-overlay");
    o.querySelector("[data-modal-close]").click(); await tick(20);
    ok("Sign-in: a ✕ that cancels (\"\") without asking", !o.isConnected && r === "" && !question()); }

  console.log("\n=== Temporary password ===");
  w.showTemporaryPassword_({ name: "Lee" }, "TEMP-PASS-1");
  { const o = d.querySelector(".admin-pass-overlay");
    ok("it has a ✕", !!o.querySelector("[data-modal-close]"));
    esc(); await tick(20);
    ok("Escape now works — but asks first, since the password is shown only once", !!question() && /^Close without copying the password\?/.test(question().dataset.message) && o.isConnected);
    question().querySelector("#cmCancel").click(); await tick(20);
    ok("…Keep it open keeps it", !question() && o.isConnected && d.getElementById("tempPassword").textContent === "TEMP-PASS-1");
    o.querySelector("[data-modal-close]").click(); await tick(20);
    question().querySelector("#cmOk").click(); await tick(20);
    ok("…Close closes it", !o.isConnected); }
  w.showTemporaryPassword_({ name: "Lee" }, "TEMP-PASS-2");
  { const o = d.querySelector(".admin-pass-overlay");
    d.getElementById("tempDone").click(); await tick(20);
    ok("Done closes it without asking", !o.isConnected && !question()); }

  console.log("\n=== Voiding an order is the shared question window ===");
  { let r = "pending"; w.showDeleteConfirmModal("ORD-9", { customerName: "Pat Example", contact: "pat@example.com", total: 20, items: [{ name: "Tee", size: "M", qty: 2, lineTotal: 20 }] }).then(v => { r = v; });
    const q = question();
    ok("a confirmModal_ window titled “⚠ Void this order?”, with the order and what voiding does", !!q && q.querySelector("[data-dialog-title]").textContent === "⚠ Void this order?" &&
      /Order ORD-9 will be marked void/.test(q.querySelector(".cm-text").textContent) && /• Tee \(M\) × 2 — \$20\.00/.test(q.querySelector(".cm-text").textContent) && /Total: \$20\.00/.test(q.querySelector(".cm-text").textContent));
    ok("…a required reason: Void order stays off until one is typed", q.querySelector("#cmOk").textContent === "Void order" && q.querySelector("#cmOk").disabled === true && q.querySelector("#cmReason").getAttribute("maxlength") === "300");
    type(q.querySelector("#cmReason"), "Duplicate order");
    q.querySelector("#cmOk").click(); await tick(20);
    ok("…answering resolves the reason", r === "Duplicate order" && !question()); }
  { let r = "pending"; w.showDeleteConfirmModal("ORD-9", null).then(v => { r = v; });
    question().querySelector("#cmCancel").click(); await tick(20);
    ok("…Cancel resolves false", r === false); }

  console.log("\n=== Form windows of the shared kind ask before discarding ===");
  // The window's call passes guard: true before the next window's call starts.
  const guarded = (title) => { const i = adminJs.indexOf(title); if (i < 0) return false; const g = adminJs.indexOf("guard: true", i), next = adminJs.indexOf("inventoryModal_(", i + 5);
    return g > 0 && (next < 0 || g < next); };
  for (const t of ['inventoryModal_("Record refund"', 'inventoryModal_("Shipping information"', 'inventoryModal_(`Rush — ', 'inventoryModal_(`Dates — ', 'inventoryModal_("Enter a blank"',
    'inventoryModal_("Write off stock — "', 'inventoryModal_(isNew ? "New vendor"', 'inventoryModal_(isNew ? "New graphic"', 'inventoryModal_("Abort job"'])
    ok(t.replace("inventoryModal_(", "") + " … passes guard: true", guarded(t));
  { const { ov: m } = w.inventoryModal_("A form", `<input id="ff">`, 400, { guard: true });
    type(m.querySelector("#ff"), "x"); m.querySelector("[data-modal-close]").click(); await tick(20);
    ok("(a guarded shared window asks the same question)", !!question() && /^Discard changes\?/.test(question().dataset.message));
    question().querySelector("#cmOk").click(); await tick(20); }

  console.log("\n=== Leaving an edit page with unsaved changes asks first ===");
  const app = d.getElementById("app");
  await w.renderPackageSizes(app);
  await wait(() => d.getElementById("pkgSave"));
  ok("Package sizes opens clean", w._prodFormDirty === false);
  type(d.querySelector(".pkg-name"), "Smaller");
  ok("…typing a size marks it changed", w._prodFormDirty === true);
  w.location.hash = "#orders"; await wait(() => question());
  ok("…leaving asks “Leave without saving?” and stays put", !!question() && /^Leave without saving\?/.test(question().dataset.message) && !!d.getElementById("pkgSave"));
  question().querySelector("#cmCancel").click(); await tick(30);
  ok("…Stay keeps the page and what was typed", !!d.getElementById("pkgSave") && d.querySelector(".pkg-name").value === "Smaller" && w._prodFormDirty === true);
  d.getElementById("pkgSave").click(); await wait(() => sent.some(b => b.action === "setBoxPresets")); await tick(60);
  ok("…Save clears it: leaving no longer asks", w._prodFormDirty === false);
  await w.renderPackageSizes(app); await wait(() => d.getElementById("pkgAddRow"));
  d.getElementById("pkgAddRow").click();
  ok("…a size added with + Add size counts as a change", w._prodFormDirty === true);

  await w.renderBrandRules(app);
  await wait(() => d.getElementById("brSave"));
  ok("Brand rules opens clean", w._prodFormDirty === false);
  type(d.getElementById("brQty"), "50");
  ok("…a typed change marks it", w._prodFormDirty === true);
  d.getElementById("brAdd").click();
  ok("…still changed after + Add brand redraws it", w._prodFormDirty === true && !!d.querySelector(".br-row"));
  d.getElementById("brSave").click(); await wait(() => sent.some(b => b.action === "updateBrandRules")); await tick(60);
  ok("…Save clears it", w._prodFormDirty === false);

  ok("Shop rate watches its panel (rows added / removed count) and Save shop rate clears it",
    /shopRateDraw_\(\);\n\s*\/\/[^\n]*\n\s*watchPageDirty_\(document\.getElementById\("srPanel"\), "#srAddExtra, #srAddEquip, #srAddPerson, #srAddHomeCost/.test(adminJs) &&
    /shopRateDraw_\(\);\n\s*window\._prodFormDirty = false;\s*\/\/ saved/.test(adminJs));
  ok("the shop setup wizard watches each screen's fields (not the blank search), and Save & exit leaves without asking",
    /watchPageDirty_\(root\.querySelector\("\.wiz-screen"\)\)/.test(adminJs) && /#wizBlankSearch"\); if \(searchBox\) searchBox\.setAttribute\("data-no-dirty", ""\)/.test(adminJs) &&
    /await wizSaveState_\(\); window\._prodFormDirty = false;/.test(adminJs));
  w._prodFormDirty = false;

  console.log("\n=== Remove duplicates asks first ===");
  ok("Remove duplicates asks how many photos and that it can't be undone, with a red Remove", /askConfirm_\(`Remove \$\{picks\.length\} duplicate photo/.test(adminJs) && /this can't be undone/.test(adminJs) && /\{ confirmLabel: "Remove", danger: true \}\)\) return;/.test(adminJs));
  process.exit(0);
})().catch(e => { console.error(e); console.log("crashed:", false); process.exit(1); });
