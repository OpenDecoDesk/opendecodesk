// The Blanks screen opens on what was in stock at some point in a year, as Count stock does (test801), and reads only that.
// Each blank it lists has only part of its sizes then, so this checks above all that nothing is saved, called new or left out
// of a total or a warning because it isn't in the list. Real page, API and database (testlib/stock-page.js); every name is
// invented.
process.env.TZ = process.env.TZ || "UTC";
const clock = require("./testlib/steady-clock.js");
clock.startAt("2026-11-12T18:00:01Z");
const { ok } = require("./testlib/check");
const { budgetShop } = require("./testlib/budget-shop.js");

// A page that waits for an answer nobody gives would end the test early, looking as if it passed.
let ended = false;
process.on("exit", () => { if (!ended) ok("the test ran to its end", false); });

(async () => {
  const S = await budgetShop({ products: 4 }), { d1, db } = S;
  d1._raw.exec("DELETE FROM ready_to_ship; DELETE FROM product_blank_links; DELETE FROM blanks; UPDATE admin_sessions SET expiresAt = '2099-01-01T00:00:00.000Z'");
  // name, { color: { size: on hand } }; added before the year unless said.
  const blank = async (name, colors, { added = "2024-03-01T00:00:00.000Z", ...more } = {}) => {
    const id = (await db.createBlank(d1, { name, productType: "cap", vendor: "Sample Supply", ...more, colors: Object.entries(colors).map(([color, sizes]) => ({ color, images: [{ url: `https://images.example.com/${encodeURIComponent(name + color)}.jpg` }],
      sizes: Object.keys(sizes).map(size => ({ size, purchasePrice: 0, quantity: 0 })) })) })).id;
    for (const [color, sizes] of Object.entries(colors)) for (const [size, n] of Object.entries(sizes))
      d1._raw.run("UPDATE blank_sizes SET quantity = ?, purchasePriceCents = 400, vendorPriceCents = 350 WHERE blankId = ? AND color = ? AND size = ?", [n, id, color, size]);
    d1._raw.run("UPDATE blanks SET createdAt = ? WHERE id = ?", [added, id]);
    return id;
  };
  const move = (id, color, size, n, at) => d1._raw.run("INSERT INTO inventory_movements (blankId, color, size, qtyDelta, kind, occurredAt, createdAt) VALUES (?, ?, ?, ?, 'adjust', ?, 'x')", [id, color, size, n, at]);
  const tee = await blank("Alpha tee", { Navy: { S: 5, M: 0, L: 2 }, Black: { S: 0, M: 0 } });   // Navy M: bought and used up this year
  move(tee, "Navy", "M", 6, "2026-02-02T12:00:00.000Z"); move(tee, "Navy", "M", -6, "2026-05-02T12:00:00.000Z");
  const lastYear = await blank("Beta tee", { White: { S: 0, M: 0 } });
  move(lastYear, "White", "S", 6, "2025-06-02T12:00:00.000Z"); move(lastYear, "White", "S", -6, "2025-07-02T12:00:00.000Z");
  const minus = await blank("Gamma tee", { Red: { M: -3, L: 0 } });
  const held = await blank("Delta tee", { Green: { OSFA: 0 }, Plum: { OSFA: 0 } });   // Green: 4 set aside, though none are on hand
  const old = await blank("Epsilon tee", { Grey: { M: 6, L: 0 } });
  await db.setBlankArchived(d1, old, true);
  const low = await blank("Zeta tee", { Teal: { S: 0, M: 0 } });   // below its reorder point, last in stock years ago
  d1._raw.run("UPDATE blank_sizes SET reorderPoint = 3 WHERE blankId = ? AND size = 'M'", [low]);
  const added = await blank("Eta tee", { Lime: { S: 0, M: 0 } }, { added: "2026-04-04T00:00:00.000Z" });
  const never = await blank("Theta tee", { Coral: { S: 0, M: 0 } }, { sku: "TH-100", vendorConnectionId: null });
  await db.setBlankLink(d1, "club", "p1", "", "OSFA", held, "Green", "OSFA");
  await db.insertOrder(d1, { orderId: "S-0", orgId: "club", customerName: "Pat Example", contact: "", paymentMethod: "Check", placedAt: "2026-11-02T12:00:00Z" },
    [{ productId: "p1", name: "Cap", type: "cap", size: "OSFA", qty: 4, unitPrice: 20, lineTotal: 80 }]);
  d1._raw.exec("UPDATE order_items SET blankOrderedAt = '2026-11-03', blankReceivedAt = '2026-11-04' WHERE orderId = 'S-0'");
  const act = async (b) => S.admin({ org: "club", ...b }, { warm: true });
  const count = (id) => d1.q("SELECT count(*) n FROM blank_sizes WHERE blankId = ?", id)[0].n;

  const { w, d, wait, settled, sent, answer } = await require("./testlib/stock-page")(S);
  w.eval('setAdminTimeZone_("America/Denver")');   // as signing in does
  const $ = (id) => d.getElementById(id), fire = (el, type) => el.dispatchEvent(new w.Event(type, { bubbles: true }));
  const tick = async (id, on) => { $(id).checked = on; fire($(id), "change"); await settled(); };
  const pick = async (id, v) => { $(id).value = v; fire($(id), "change"); await settled(); };
  const search = (text) => { $("blankSearch").value = text; fire($("blankSearch"), "input"); };
  const open = async () => { await w.renderAdminBlanks($("app")); await settled(); };
  const listed = () => [...d.querySelectorAll("[data-blank-row]")].map(tr => Number(tr.dataset.blankRow)).sort((a, b) => a - b).join();
  const ids = (...list) => list.sort((a, b) => a - b).join();
  const row = (id) => d.querySelector(`[data-blank-row="${id}"]`);
  const cells = (id) => [...row(id).querySelectorAll(".blank-size-cell")].map(c => c.textContent.split(" · $")[0].split(" · avg")[0].trim().replace(/ \$.*$/, "").replace(/ ·$/, "")).join(", ");
  const colors = (id) => [...row(id).querySelectorAll("td:nth-child(4) strong")].map(c => c.textContent).join();
  const panel = () => $("blanksPanel").textContent.replace(/\s+/g, " "), note = () => $("blankHidden").textContent, asked = (a) => sent.filter(b => b.action === a);
  const modal = () => [...d.querySelectorAll(".admin-modal")].pop();

  console.log("=== Opening ===");
  await open();
  ok("it opens on this year, with the option on", $("blankInStock").checked && $("blankYear").value === "2026" && [...$("blankYear").options].map(o => o.value).join() === "2026,2025");
  ok("the same words as Count stock, with the year in them for a screen reader", $("blankInStock").labels[0].textContent.trim() === "Only items in stock at some point in" && $("blankInStock").getAttribute("aria-label") === "Only items in stock at some point in 2026" && $("blankYear").getAttribute("aria-label") === "Year");
  ok("it asks for that part alone, never for every blank", asked("getBlanksInStock").length === 1 && asked("getBlanksInStock")[0].year === 2026 && !asked("getBlanks").length);
  ok("listed: what has stock or had any this year, and what needs doing; not what was last in stock before, or never", listed() === ids(tee, minus, held, low, added));
  ok("…of a blank only those sizes, also one used up this year, and only their colors", cells(tee) === "S: 5, M: 0, L: 2" && colors(tee) === "Navy");
  ok("a size below 0 is listed, and marked", /M: -3 · below 0/.test(cells(minus)) && !/L: 0/.test(cells(minus)) && /1 size is below 0, which is a mistake/.test(note()));
  ok("a size set aside for an order is listed, though none are on hand", /OSFA: 0 · 4 set aside/.test(cells(held)) && colors(held) === "Green" && /0 units · 4 set aside/.test(row(held).textContent));
  ok("a size below its reorder point is listed, though it was never in stock this year", /M: 0/.test(cells(low)) && !/S: 0/.test(cells(low)));
  ok("a blank added this year is listed without sizes, saying why", /None in stock in 2026/.test(row(added).textContent) && !row(added).querySelector(".blank-size-cell"));
  ok("the photo beside a color is there", /Alpha/.test(decodeURIComponent(row(tee).querySelector("td:nth-child(4) img").src)));
  ok("the note says it isn't everything, and how many blanks aren't listed", /^This isn't everything: only sizes in stock at some point in 2026 are listed/.test(note()) && /2 blanks aren't listed\./.test(note()) && $("blankHidden").getAttribute("role") === "status" && !$("blankShowHidden").hidden && $("blankShowHidden").textContent === "Show all blanks");
  ok("an archived blank with stock is named, and the total isn't called the total", /Not listed or in the totals: 1 archived blank with 6 pieces on hand\. Tick Show archived to see it\./.test(note()) && /Held value \(archived blanks not included\): \$16\.00 \(4 units\)/.test(panel()) && !/Total held/.test(panel()));
  await tick("blankShowArchived", true);
  ok("with Show archived it is listed, and the total is the total", listed() === ids(tee, minus, held, low, added, old) && /Total held inventory value: \$40\.00 \(10 units\)/.test(panel()) && asked("getBlanksInStock").length === 1);
  const totalYear = panel().match(/Total held inventory value: .*$/)[0];
  d1._raw.run("INSERT INTO blank_stand_ins (blankId, generalBlankId) VALUES (?, ?)", [tee, never]); await w.refreshBlanks_($("app")); await settled();
  ok("what a blank stands in for is named under it, also when that isn't listed", !row(never) && /Stand-in for Theta tee/.test(row(tee).textContent));
  d1._raw.exec("DELETE FROM blank_stand_ins"); await w.refreshBlanks_($("app")); await settled(); sent.length = 0;
  await pick("blankGroup", "low");
  ok("Below reorder point misses nothing", listed() === ids(low));
  await pick("blankGroup", "");
  await pick("blankYear", "2025");
  ok("last year: also what sold out then", listed() === ids(tee, lastYear, minus, held, low, added, old) && cells(lastYear) === "S: 0" && /in 2025 are listed/.test(note()) && $("blankInStock").getAttribute("aria-label").endsWith("2025"));
  await pick("blankYear", "2026"); await tick("blankShowArchived", false);

  console.log("=== Everything ===");
  await tick("blankInStock", false);
  ok("off: every blank in use with every size, the note gone, the year greyed out", listed() === ids(tee, lastYear, minus, held, low, added, never) && cells(tee).split(",").length === 3 + 2 && note() === "" && $("blankShowHidden").hidden && $("blankYear").disabled);
  await tick("blankShowArchived", true);
  ok("the totals are the same with and without the option", panel().match(/Total held inventory value: .*$/)[0] === totalYear);
  await pick("blankGroup", "low"); ok("…and so is Below reorder point", listed() === ids(low)); await pick("blankGroup", "");
  await tick("blankShowArchived", false);
  await open();
  ok("coming back to the screen: it stays off, like the other boxes", !$("blankInStock").checked && listed() === ids(tee, lastYear, minus, held, low, added, never));
  await tick("blankInStock", true);
  ok("on again", listed() === ids(tee, minus, held, low, added));
  $("blankShowHidden").click(); await settled();
  ok("Show all blanks turns it off and puts the keyboard on the box", !$("blankInStock").checked && listed().split(",").length === 7 && d.activeElement === $("blankInStock"));
  await tick("blankInStock", true);

  console.log("=== Searching ===");
  search("coral");
  ok("nothing matches: it says the list may not have it, and offers all", listed() === "" && /Nothing in this list matches\. It may be a blank or a size that wasn't in stock in 2026\./.test(panel()) && $("blankSearchAll").textContent === "Search all blanks");
  $("blankSearchAll").click(); await settled();
  ok("Search all blanks finds it, with the search still there", listed() === String(never) && $("blankSearch").value === "coral" && !$("blankInStock").checked && d.activeElement === $("blankSearch"));
  search("no such thing"); ok("with everything listed there is no more to offer", /No blanks match/.test(panel()) && !$("blankSearchAll"));
  await tick("blankInStock", true);
  search("<img src=x onerror=alert(1)>"); ok("what is typed never becomes part of the page", !$("blanksPanel").querySelector("img"));
  search("navy"); ok("one in the list is found, and its value is called that", listed() === ids(tee) && /Matching blanks' held value.*\$28\.00/.test(panel()));
  search("");

  console.log("=== Changing a blank from a list with part of it ===");
  w.blankEdit(tee); w.blankEdit(tee);
  await wait(() => modal() && modal().querySelector("[data-sf=size]")); await settled();
  ok("Edit opens the whole blank, once, also the sizes the list leaves out", d.querySelectorAll(".admin-modal").length === 1 && modal().querySelectorAll("[data-sf=size]").length === 5);
  ok("…and offers every other blank to stand in for, by name", [...modal().querySelectorAll("#blkStandsIn input")].map(c => Number(c.value)).includes(never));
  modal().querySelector("#blkName").value = "Alpha tee II"; fire(modal().querySelector("#blkName"), "input"); const from = sent.length;
  modal().querySelector("#blkSaveBtn").click(); await settled();
  const saved = sent.slice(from).find(b => b.action === "updateBlank");
  ok("saving it loses no size, color or stock", count(tee) === 5 && d1.q("SELECT quantity q FROM blank_sizes WHERE blankId = ? ORDER BY color, size", tee).map(r => r.q).join() === "0,0,2,0,5" && d1.q("SELECT count(*) n FROM blank_colors WHERE blankId = ?", tee)[0].n === 2);
  ok("the answer isn't the whole list, and isn't asked for after it either", saved.noList === true && !sent.slice(from).some(b => b.action === "getBlanks"));
  ok("the blank just edited is listed whole, and marked", /Alpha tee II/.test(row(tee).textContent) && colors(tee) === "Navy,Black" && row(tee).classList.contains("row-flash"));
  // A new one: no stock and no history.
  $("blankAddBtn").click(); await wait(() => modal() && modal().querySelector("#blkName")); await settled();
  ok("+ New blank offers the blanks that aren't listed to stand in for", [...modal().querySelectorAll("#blkStandsIn input")].map(c => Number(c.value)).includes(never));
  modal().querySelector("#blkName").value = "Iota tee";
  for (const [q, add, v] of [["[data-cfield=color]", "#blkAddColor", "Sky"], ["[data-sf=size]", "[data-size-add]", "S"]]) { if (!modal().querySelector(q)) modal().querySelector(add).click(); const el = modal().querySelector(q); el.value = v; fire(el, "input"); }
  modal().querySelector("#blkSaveBtn").click(); await settled();
  const made = (d1.q("SELECT id FROM blanks WHERE name = 'Iota tee'")[0] || {}).id;
  ok("a blank just added is listed with its sizes, though it has no stock", /^S: 0\b/.test(cells(made)));
  await pick("blankYear", "2025"); await pick("blankYear", "2026"); await open();
  ok("…and stays so with another year, and when the screen is opened again", /^S: 0\b/.test(cells(made)) && colors(tee) === "Navy,Black");
  d1._raw.run("DELETE FROM blanks WHERE id = ?", [made]); await w.refreshBlanks_($("app")); await settled();
  ok("one deleted elsewhere is gone", !row(made));
  d1._raw.run("DELETE FROM blanks WHERE id = ?", [minus]); answer(() => true); w.blankEdit(minus); await settled();
  ok("opening one that is gone says so, and the list is read again", !modal() && /isn't on file any more/.test(d.body.textContent) && !row(minus));
  w.blankMerge(held); await wait(() => modal() && modal().querySelector(".mrgSrc")); await settled();
  ok("Merge offers every other blank, also the ones that aren't listed", [...modal().querySelectorAll(".mrgSrc")].map(c => Number(c.value)).sort((a, b) => a - b).join() === ids(tee, lastYear, old, low, added, never));
  modal().remove();
  w.blankArchive(added); await settled();
  ok("Archive takes it off the list", !row(added) && !!d1.q("SELECT archivedAt a FROM blanks WHERE id = ?", added)[0].a);
  await tick("blankShowArchived", true); ok("…where Show archived has it", !!row(added)); w.blankUnarchive(added); await settled(); await tick("blankShowArchived", false);
  ok("…and Unarchive puts it back", !!row(added));

  console.log("=== Two lists at once, and one that can't be had ===");
  const real = w.fetch; let let_ = null;
  w.fetch = async (u, i) => { const b = i && i.body ? JSON.parse(i.body) : {}; if (let_ === null && b.action === "getBlanksInStock" && b.year === 2025) await new Promise(r => { let_ = r; }); return real(u, i); };
  $("blankYear").value = "2025"; fire($("blankYear"), "change"); await settled(1);
  ok("while another list is on its way the note says so, not what was listed", note() === "Reading the list…" && $("blankShowHidden").hidden);
  $("blankYear").value = "2026"; fire($("blankYear"), "change"); await settled(1); let_(); await settled();
  ok("the one asked for last is shown, whichever comes last", /in 2026 are listed/.test(note()) && !row(lastYear));
  w.fetch = async (u, i) => { const b = i && i.body ? JSON.parse(i.body) : {}; if (b.action === "getBlanks") throw new Error("offline"); return real(u, i); };
  await tick("blankInStock", false);
  ok("when it can't be had the list stays, and the box goes back to what is listed", $("blankInStock").checked && !$("blankYear").disabled && /in 2026 are listed/.test(note()) && !!row(tee) && /The list wasn't changed/.test(d.body.textContent));
  await w.findDuplicateBlankPhotos_(() => {}); await settled();
  ok("a tool that needs every blank doesn't go on without them", !modal() && /Couldn't load the blanks/.test(d.body.textContent));
  w.fetch = real;

  // Every blank asked for, and one opened or a new one begun before they are in: its answer, with the others by name only,
  // comes last. What is opened next must still be whole.
  const rowsOf = (id) => JSON.stringify([d1.q("SELECT color, size, quantity, vendorPriceCents FROM blank_sizes WHERE blankId = ? ORDER BY color, size", id), d1.q("SELECT color, imagesJson FROM blank_colors WHERE blankId = ? ORDER BY color", id), d1.q("SELECT notes, name FROM blanks WHERE id = ?", id)]);
  const holdBack = (action) => { const h = {}; w.fetch = async (u, i) => { const b = i && i.body ? JSON.parse(i.body) : {}; if (b.action === action && !h.go) await new Promise(r => { h.go = r; }); return real(u, i); }; return h; };
  for (const [what, begin] of [["Edit", () => w.blankEdit(held)], ["+ New blank", () => $("blankAddBtn").click()]]) {
    await tick("blankInStock", true); const h = holdBack("getBlank");
    $("blankShowHidden").click(); begin(); await settled(1); h.go(); await wait(() => modal()); await settled(); w.fetch = real;
    modal().remove(); const as = rowsOf(tee);
    w.blankEdit(tee); await wait(() => modal()); await settled();
    const whole = modal().querySelectorAll("[data-sf=size]").length === count(tee) && count(tee) === 5;
    modal().querySelector("#blkSaveBtn").click(); await settled();
    ok(`${what}, with its answer after the list of every blank: the next blank opened is whole, and saving it changes nothing`, !$("blankInStock").checked && whole && !modal() && rowsOf(tee) === as);
  }
  // A blank archived while every blank is read, its answer last: that one has no list in it.
  await tick("blankInStock", true); let h = holdBack("setBlankArchived");
  w.blankArchive(held); await settled(1); $("blankShowHidden").click(); await settled(1); h.go(); await settled();
  ok("a blank archived before every blank was read isn't left on the list", !row(held) && !!d1.q("SELECT archivedAt a FROM blanks WHERE id = ?", held)[0].a);
  w.fetch = real; await tick("blankInStock", true); await tick("blankShowArchived", true); w.blankUnarchive(held); await settled(); await tick("blankShowArchived", false);
  // The tools ask for every blank each time while the screen has only a part: nothing older is kept.
  h = holdBack("setBlankArchived"); await w.everyBlank_(); w.blankArchive(held); await settled(1); await w.everyBlank_(); h.go(); await settled();
  ok("…and the tools that need every blank know it", !!(await w.everyBlank_()).find(b => b.id === held).archivedAt);
  w.fetch = real; await tick("blankShowArchived", true); w.blankUnarchive(held); await settled(); await tick("blankShowArchived", false);
  let late = null; w.fetch = async (u, i) => { const r = await real(u, i); if (!late && JSON.parse(i.body).action === "getBlanks") await new Promise(f => { late = f; }); return r; };
  const tool = w.everyBlank_(); await wait(() => late); w.blankArchive(held); await wait(() => !row(held)); late(); await tool; await settled();
  ok("…also when one of them was reading while it was archived", !!(await w.everyBlank_()).find(b => b.id === held).archivedAt);
  w.fetch = real; await tick("blankShowArchived", true); w.blankUnarchive(held); await settled(); await tick("blankShowArchived", false);
  w.fetch = async (u, i) => { const b = i && i.body ? JSON.parse(i.body) : {}; if (b.action === "getBlanksInStock") throw new Error("offline"); return real(u, i); };
  await w.refreshBlanks_($("app")); await settled();
  ok("the same list can't be read again: that is said, and nothing about a list that isn't there", /Couldn't reach the server/.test(panel()) && note() === "" && $("blankShowHidden").hidden);
  w.fetch = real; await tick("blankInStock", true); await w.refreshBlanks_($("app")); await settled();
  w.fetch = async (u, i) => { const b = i && i.body ? JSON.parse(i.body) : {}; if (b.action === "getBlanks") throw new Error("offline"); return real(u, i); };
  $("blankInStock").checked = false; await w.refreshBlanks_($("app")); await settled();
  ok("something was changed and the other list can't be read: the old one isn't shown as if it were current", /Couldn't reach the server/.test(panel()) && note() === "");
  w.fetch = real; await tick("blankInStock", false); await w.everyBlank_(); const app = $("app"), kept = [...app.childNodes]; app.replaceChildren(); d1._raw.run("UPDATE blanks SET sku = 'NEW' WHERE id = ?", [tee]); await w.refreshBlanks_(app);
  ok("a change answered after the screen was left: what needs every blank reads them again", (await w.everyBlank_()).find(b => b.id === tee).sku === "NEW"); app.replaceChildren(...kept);
  w.fetch = real; await tick("blankInStock", true); await w.refreshBlanks_($("app")); await settled(); ok("…until it can", !!row(tee) && /in 2026 are listed/.test(note()));

  console.log("=== What goes through every blank ===");
  w.eval("window.ResizeObserver = window.ResizeObserver || class { observe(){} disconnect(){} }; photoFingerprint_ = async () => ({ sha: '', look: null });");
  await w.findDuplicateBlankPhotos_(() => {}); await settled();
  ok("Find duplicate photos has every blank, and says so", /This covers every blank on file, also the ones the list leaves out/.test(modal().textContent)); modal().remove();
  await w.showVendorFileImport_("new", () => {}); await settled();
  ok("a vendor's file is compared with every blank, so none is made twice", (await w.everyBlank_()).some(b => b.sku === "TH-100" && b.sizes.length === 2)); modal().remove();
  $("blankOrderBtn").click(); await wait(() => modal()); await settled();
  ok("Receive order has every blank to choose from", modal().innerHTML.includes("Theta tee")); modal().remove();
  const all = (await act({ action: "getBlanks" })).body;
  ok("what other screens are sent is as it was: every blank, whole", all.blanks.length === 7 && all.blanks.reduce((n, b) => n + b.sizes.length, 0) === d1.q("SELECT count(*) n FROM blank_sizes")[0].n && ["reserved", "needsPriceCheck", "products", "lowStock"].every(k => k in all));
  ok("the price reminder's link opens the screen on all of them", /data-admin-action="openAllBlanks_"/.test(w.priceReminderHtml_({ blanks: [{ id: 1, name: "x" }], products: [] })));

  await w.refreshBlanks_($("app"), [{ blankId: lastYear }]); await settled();
  ok("what a file added or changed is listed whole too", cells(lastYear).split(",").length === 2);
  console.log("=== The server ===");
  const ask = (b) => act({ action: "getBlanksInStock", ...b });
  for (const bad of [{}, { year: "soon" }, { year: 20 }, { year: 2026, ids: ["x"] }, { year: 2026, ids: [{ valueOf: 1 }] }]) ok(`refused: ${JSON.stringify(bad)}`, (await ask(bad)).status === 400);
  ok("one blank that isn't on file: said, not an empty one to edit", (await act({ action: "getBlank", id: 99999 })).status === 404);
  await act({ action: "countBlankStock", noList: true, rows: [{ blankId: tee, color: "Navy", size: "S", counted: 4, onHand: 5 }] });
  const cold = await ask({ year: 2026 }), reads = cold.log.map(x => x.replace(/^\d+: /, ""));
  ok("without a kept copy it reads neither every size nor every photo", !reads.some(x => /FROM blank_sizes( ORDER BY .*)?$/.test(x) || /FROM blank_colors( ORDER BY .*)?$/.test(x)));
  await act({ action: "getBlanks" }); const warm = await ask({ year: 2026 });
  ok("with one it reads only the movements, and the answer is the same", !warm.log.some(x => /quantity <> 0|blank_colors/.test(x)) && JSON.stringify(warm.body) === JSON.stringify(cold.body));
  const plan = (sql) => d1.q("EXPLAIN QUERY PLAN " + sql).map(x => x.detail).join(" | ");
  ok("what is below its reorder point comes from its own index", /USING INDEX idx_blank_sizes_reorder/.test(plan("SELECT * FROM blank_sizes WHERE reorderPoint IS NOT NULL")) && !(await act({ action: "getBlanks" })).log.some(x => /SELECT \* FROM blank_sizes$/.test(x)));

  console.log("=== January, and an empty shop ===");
  const opensOn = async (iso) => { clock.startAt(iso); w.eval("window._blanksView = undefined"); await open(); return $("blankYear").value + ":" + [...$("blankYear").options].map(o => o.value).join(); };
  ok("in January it opens on the year before", await opensOn("2027-01-12T18:00:01Z") === "2026:2027,2026");
  ok("…and from February 1 at the shop on the new one", await opensOn("2027-02-01T05:00:00Z") === "2026:2027,2026" && await opensOn("2027-02-01T08:00:00Z") === "2027:2027,2026");
  d1._raw.exec("DELETE FROM order_items; UPDATE blank_sizes SET quantity = 0, reorderPoint = NULL; DELETE FROM inventory_movements; UPDATE blanks SET createdAt = '2024-01-01T00:00:00.000Z', archivedAt = NULL"); await open();
  ok("nothing in stock that year: it says so, with a way to the rest", /No blanks were in stock at some point in 2027/.test(panel()) && $("blankSearchAll").textContent === "Show all blanks");
  d1._raw.exec("UPDATE blanks SET archivedAt = '2024-02-01T00:00:00.000Z'"); await open();
  ok("every blank archived: it says that", /Every blank is archived\. Tick Show archived to see the 7\./.test(panel()));
  d1._raw.exec("DELETE FROM blanks"); await open();
  ok("a shop without blanks is told how to add one", /No blanks yet\. Click "\+ New blank"/.test(panel()) && !$("blankSearchAll"));

  ended = true;
  process.exit(process.exitCode || 0);
})().catch(e => { console.error(e); ok("test797 crashed", false); process.exit(1); });
