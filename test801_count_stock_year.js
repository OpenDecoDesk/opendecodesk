// Count stock opens on what was in stock at some point in a year (this one, or in January the one before), and reads only
// that from the database. Most of what is on file isn't on the page then, so this checks above all that a count typed is
// never lost, changed or recorded for something else because its row isn't in the list. Real page, API and database
// (testlib/stock-page.js); every name is invented.
process.env.TZ = process.env.TZ || "UTC";
const clock = require("./testlib/steady-clock.js");
clock.startAt("2027-01-12T18:00:01Z");
const { ok } = require("./testlib/check");
const { budgetShop } = require("./testlib/budget-shop.js");

// A page that waits for an answer nobody gives would end the test early, looking as if it passed.
let ended = false;
process.on("exit", () => { if (!ended) ok("the test ran to its end", false); });

(async () => {
  const S = await budgetShop({ products: 4 }), { d1, db } = S;
  d1._raw.exec("DELETE FROM ready_to_ship; DELETE FROM product_blank_links; DELETE FROM blanks; UPDATE admin_sessions SET expiresAt = '2099-01-01T00:00:00.000Z'");
  const act = async (b) => S.admin({ org: "club", ...b }, { warm: true });
  const blank = async (name, colors, more = {}) => (await db.createBlank(d1, { name, productType: "cap", vendor: "Sample Supply", ...more, colors: Object.entries(colors).map(([color, sizes]) => ({ color, images: [],
    sizes: sizes.map(size => ({ size, purchasePrice: 4, quantity: 0 })) })) })).id;
  const setStock = (id, color, size, n) => d1._raw.run("UPDATE blank_sizes SET quantity = ? WHERE blankId = ? AND color = ? AND size = ?", [n, id, color, size]);
  const move = (id, color, size, n, at, voided) => d1._raw.run("INSERT INTO inventory_movements (blankId, color, size, qtyDelta, kind, occurredAt, createdAt, voidedAt) VALUES (?, ?, ?, ?, 'adjust', ?, '2027-01-05T00:00:00.000Z', ?)", [id, color, size, n, at, voided ? "2027-01-05T00:00:00.000Z" : null]);
  const names = (r) => r.body.rows.map(x => [x.color, x.size].join(" ")).sort().join(", ");
  const list = async (b = {}) => act({ action: "getBlankStockCount", ...b });

  console.log("=== What was in stock at some point in the year ===");
  // Each size is named for its story.
  const Z = ["carried over", "below 0", "bought and used up", "sold out before", "voided", "voided, used", "backdated", "corrected to 0", "made into stock", "this January only", "never", "last minute", "first minute", "plain day"];
  const a = await blank("Alpha tee", { Navy: Z });
  setStock(a, "Navy", "carried over", 7); setStock(a, "Navy", "below 0", -2);
  const two = (size, d, v) => { move(a, "Navy", size, 5, d, v); move(a, "Navy", size, -5, d, v); };
  two("bought and used up", "2026-05-02T12:00:00.000Z"); two("sold out before", "2025-11-20T12:00:00.000Z"); two("voided", "2026-04-04T12:00:00.000Z", true);
  move(a, "Navy", "voided, used", 5, "2025-03-04T12:00:00.000Z"); move(a, "Navy", "voided, used", -5, "2026-03-04T12:00:00.000Z");
  two("backdated", "2026-12-30T12:00:00.000Z"); two("this January only", "2027-01-08T12:00:00.000Z");
  // On the shop's clock (Denver, 7 hours behind): 11:59 pm on December 31 two years ago, and half past midnight on January 1.
  two("last minute", "2025-12-31T23:59:00.000Z"); two("first minute", "2026-01-01T07:30:00.000Z"); two("plain day", "2026-01-01");
  await act({ action: "countBlankStock", at: "2026-12-31T20:00:00.000Z", rows: [{ blankId: a, color: "Navy", size: "corrected to 0", counted: 3, onHand: 0 }] });
  await act({ action: "countBlankStock", at: "2026-12-31T20:00:00.000Z", rows: [{ blankId: a, color: "Navy", size: "corrected to 0", counted: 0, onHand: 3 }] });
  // Used making finished stock: the same kind of entry, with its own reason.
  move(a, "Navy", "made into stock", 5, "2025-02-02T12:00:00.000Z");
  d1._raw.run("INSERT INTO inventory_movements (blankId, color, size, qtyDelta, kind, reason, occurredAt, createdAt) VALUES (?, 'Navy', 'made into stock', -5, 'consume', 'finished', '2026-08-02T12:00:00.000Z', 'x')", [a]);
  const y26 = names(await list({ year: 2026 })), y27 = names(await list({ year: 2027 }));
  const has = (s, ...z) => z.every(x => s.split(", Navy ").join("|").replace("Navy ", "").split("|").includes(x));
  for (const z of ["carried over", "below 0", "bought and used up", "backdated", "corrected to 0", "made into stock", "voided, used", "first minute", "plain day"]) ok(`2026 lists: ${z}`, y26.includes("Navy " + z));
  for (const z of ["sold out before", "never", "last minute"]) ok(`2026 leaves out: ${z}`, !y26.includes("Navy " + z));
  ok("2026 leaves out a receipt that was voided", !/Navy voided(,? Navy|$)/.test(y26.replace("Navy voided, used", "")));
  ok("2027 lists what is on hand, below 0 too, and what came and went since January 1: nothing else", y27 === ["Navy below 0", "Navy carried over", "Navy this January only"].join(", "));
  ok("without a year: every size on file", (await list()).body.rows.length === Z.length);
  await db.setLocaleSettings(d1, { timeZone: "Pacific/Auckland" });
  move(a, "Navy", "never", 1, "2025-12-31T10:59:00.000Z");   // 11:59 pm on December 31 in Auckland
  const before = names(await list({ year: 2026 })); move(a, "Navy", "never", -1, "2025-12-31T11:00:00.000Z");   // and midnight
  ok("a shop ahead of UTC: the year starts at its own midnight", !before.includes("never") && names(await list({ year: 2026 })).includes("never"));
  await db.setLocaleSettings(d1, { timeZone: "America/Denver" });
  d1._raw.exec("DELETE FROM inventory_movements WHERE size = 'never'");
  for (const bad of [{ year: 2026, keys: [[1, { toString: 1, valueOf: 1 }, "S"]] }, { year: 2026, keys: [[[1], "a", "S"]] }, { year: "soon" }, { year: 20 }, { year: 2026, keys: [["x", 1, 2]] }, { year: 2026, keys: [5] }]) ok(`refused: ${JSON.stringify(bad)}`, (await list(bad)).status === 400);
  const asked = await list({ year: 2027, keys: [[a, "Navy", "never"], [a, "Navy", "deleted"]] });
  ok("a row the window has in hand comes back whatever its stock; one that isn't on file doesn't", names(asked).includes("Navy never") && !names(asked).includes("deleted"));
  ok("no costs are in the answer", !/cost|price/i.test(JSON.stringify(asked.body)));
  // A color renamed after it sold out: its history has the old name.
  const ren = await blank("Renamed tee", { "Forest green": ["S", "M"], Red: ["S", "XL"] });
  move(ren, "Forest", "S", 5, "2026-05-02T12:00:00.000Z"); move(ren, "Forest", "S", -5, "2026-05-03T12:00:00.000Z");
  ok("a size whose color was renamed is listed, with all of that blank's sizes: which one it is now nobody can tell", (await list({ year: 2026 })).body.rows.filter(r => r.blankId === ren).map(r => r.color + r.size).sort().join() === "Forest greenM,Forest greenS,RedS,RedXL");
  d1._raw.run("DELETE FROM blanks WHERE id = ?", [ren]);

  console.log("=== What it reads ===");
  const plan = (sql, ...b) => d1.q("EXPLAIN QUERY PLAN " + sql, ...b).map(x => x.detail).join(" | ");
  const reads = (await list({ year: 2026 })).log.map(x => x.replace(/^\d+: /, "")), ofSizes = reads.filter(x => /FROM blank_sizes/.test(x)), step = reads.find(x => /WITH RECURSIVE k/.test(x));
  ok("the sizes not at 0 come from their index", ofSizes.length > 0 && /USING INDEX idx_blank_sizes_in_stock/.test(plan(ofSizes.find(x => /quantity <> 0/.test(x)))));
  ok("no list of every size, and nothing of the rest of the Blanks screen", !reads.some(x => /FROM blank_sizes( ORDER BY .*)?$/.test(x) || /JOIN products p ON|blank_colors|needle_types|FROM blanks$/.test(x)));
  ok("the movements are stepped through by size, never read one by one", /SEARCH n USING COVERING INDEX idx_movements_blank_color \(\(blankId,color,size,occurredAt\)>/.test(plan(step, "2026-01-01")) && /SEARCH m USING INDEX idx_movements_blank_color \(blankId=\? AND color=\? AND size=\? AND occurredAt>\?\)/.test(plan(step, "2026-01-01")));
  const save = await act({ action: "countBlankStock", noList: true, rows: [{ blankId: a, color: "Navy", size: "carried over", counted: 6, onHand: 7 }] });
  ok("a count from the window isn't answered with the blanks, and doesn't build their list again", save.status === 200 && save.body.corrected.length === 1 && !("blanks" in save.body) && !save.log.some(x => /FROM blank_sizes ORDER BY/.test(x)));
  const plain = await act({ action: "countBlankStock", rows: [{ blankId: a, color: "Navy", size: "carried over", counted: 7, onHand: 6 }] });
  ok("…any other is, as before", Array.isArray(plain.body.blanks) && plain.log.some(x => /FROM blank_sizes ORDER BY/.test(x)));
  const screen = await act({ action: "getBlanks" });
  ok("the Blanks screen has the new numbers after both", screen.body.blanks.find(b => b.id === a).sizes.find(z => z.size === "carried over").quantity === 7);

  console.log("=== The window ===");
  const { w, d, wait, settled, sent, answer } = await require("./testlib/stock-page")(S);
  const $ = (id) => d.getElementById(id), fire = (el, type) => el.dispatchEvent(new w.Event(type, { bubbles: true }));
  const tick = async (id, on) => { $(id).checked = on; fire($(id), "change"); await settled(); };
  const year = async (y) => { $("scYear").value = String(y); fire($("scYear"), "change"); await settled(); };
  const search = (text) => { $("scSearch").value = text; fire($("scSearch"), "input"); };
  const row = (...k) => [...d.querySelectorAll("#scTable tr[data-sc]")].find(t => t.dataset.sc === k.join("|"));
  const box = (...k) => row(...k).querySelector(".sc-count"), text = (...k) => row(...k).textContent;
  const type = (k, v) => { box(...k).value = String(v); fire(box(...k), "input"); };
  const n = () => d.querySelectorAll("#scTable tr[data-sc]").length, note = () => $("scHidden").textContent, err = () => $("scErr").textContent, sum = () => $("scSum").textContent;
  const correct = async (...k) => { row(...k).querySelector('[data-sc-act="correct"]').click(); await settled(); };
  const open = async (kind = "blanks") => { w.showStockCount_(kind, () => {}); await settled(); };
  let yes = true, questions = []; answer((m) => { questions.push(m); return yes; });
  const close = async () => { $("scClose").click(); await settled(); await wait(() => !$("scTable")); };
  const qty = (...k) => d1.q("SELECT quantity q FROM blank_sizes WHERE blankId = ? AND color = ? AND size = ?", ...k)[0].q;
  const written = () => sent.filter(x => x.action === "countBlankStock").flatMap(x => x.rows.map(r => [r.size, r.onHand, r.counted].join("|")));
  const k = (size) => [a, "Navy", size];
  const label = () => $("scInStock").getAttribute("aria-label");

  await open();
  ok("it opens on what was in stock at some point last year, since this is January", $("scInStock").checked && $("scYear").value === "2026" && [...$("scYear").options].map(o => o.value).join() === "2027,2026" && label() === "Only items in stock at some point in 2026" && n() === 10);
  ok("…asking for just that", sent.at(-1).action === "getBlankStockCount" && sent.at(-1).year === 2026 && !sent.some(x => x.action === "getBlanks"));
  ok("it says this isn't everything, that the rest isn't counted, and where it is; without a number it would have to read for", /^This isn't every size: only what was in stock at some point in 2026 is listed/.test(note()) && /aren't counted or changed/.test(note()) && $("scHidden").getAttribute("role") === "status" && !$("scShowHidden").hidden && $("scShowHidden").textContent === "Show all sizes" && /^10 sizes listed ·/.test(sum()));
  ok("the one below 0 is listed, marked and mentioned", /Below 0: count it/.test(text(...k("below 0"))) && /1 size is below 0/.test(note()));
  type(k("bought and used up"), 2); type(k("corrected to 0"), "2.5"); type(k("carried over"), 0);
  await year(2027);
  ok("the other year: its rows, and the ones with something typed in them, as it was typed", box(...k("bought and used up")).value === "2" && box(...k("corrected to 0")).value === "2.5" && /whole number/.test(text(...k("corrected to 0"))) && box(...k("carried over")).value === "0" && !row(...k("backdated")) && !!row(...k("this January only")) && label().endsWith("2027"));
  search("carried"); await tick("scInStock", false); search("");
  ok("everything: all the sizes, the same counts, and no note", n() === Z.length && box(...k("bought and used up")).value === "2" && box(...k("corrected to 0")).value === "2.5" && note() === "" && $("scShowHidden").hidden && $("scYear").disabled && /2 differ/.test(sum()));
  type(k("never"), 4); type(k("sold out before"), 0);
  await tick("scInStock", true);
  ok("back: a count in a size that was never in stock is still there, and one of 0 too", box(...k("never")).value === "4" && !!row(...k("sold out before")) && /3 differ/.test(sum()) && !$("scYear").disabled);
  ok("nothing was recorded by any of this", written().length === 0);
  yes = false; questions = []; $("scAll").click(); await settled(); yes = true;
  ok("Correct all says that the sizes that aren't listed stay as they are", /Record corrections for 3 rows/.test(questions[0]) && /aren't in the list aren't counted and stay as they are/.test(questions[0]));
  $("scAll").click(); await settled();
  ok("…and sends only what was typed and differs", written().sort().join() === ["bought and used up|0|2", "carried over|7|0", "never|0|4"].join() && qty(...k("never")) === 4 && qty(...k("sold out before")) === 0);
  ok("…without asking for the lists", sent.filter(x => x.action === "countBlankStock").every(x => x.noList === true) && !sent.some(x => x.action === "getBlanks"));
  ok("…and the rows stay listed with their new numbers", box(...k("never")).value === "4" && !!row(...k("carried over")) && /0 differ/.test(sum()));
  type(k("corrected to 0"), 0); await close();

  console.log("=== A search that finds nothing in the list ===");
  await open(); search("sold out");
  ok("it offers to search everything", n() === 0 && /No size in this list matches\. It may be one that wasn't in stock in 2026\./.test($("scTable").textContent) && $("scSearchAll").textContent === "Search all sizes");
  $("scSearchAll").click(); await settled();
  ok("…which finds it, with the search and the keyboard where they were", n() === 1 && !!row(...k("sold out before")) && $("scSearch").value === "sold out" && d.activeElement === $("scSearch") && !$("scInStock").checked);
  type(k("sold out before"), 3); await correct(...k("sold out before"));
  ok("…and it can be counted", qty(...k("sold out before")) === 3);
  search("tee  LAST navy"); ok("a search finds each of its words, in any order", n() === 1 && !!row(...k("last minute")));
  search("s tee"); ok("…but a size only as a word of its own, not as a letter in another", n() === 0);
  search("no such thing"); ok("with everything listed there is nothing more to offer", /Nothing matches\./.test($("scTable").textContent) && !$("scSearchAll"));
  search(""); await tick("scInStock", true); await tick("scDiffOnly", true);
  ok("nothing listed only because nothing differs: that isn't offered either", n() === 0 && !$("scSearchAll"));
  $("scShowHidden").click(); await settled();
  ok("Show all sizes shows them all, also with Only rows with a difference ticked", n() === Z.length && !$("scDiffOnly").checked && d.activeElement === $("scInStock"));
  await close();

  console.log("=== Typed while the list is on its way ===");
  // Holds back the next answers to `action` until let go: the change they are the answer to is made, the page doesn't know yet.
  const real = w.fetch; let hold = null, held = [];
  w.fetch = async (url, init) => { const r = await real(url, init); if (hold && init && hold(JSON.parse(init.body))) { await new Promise(res => held.push(res)); } return r; };
  const go = async () => { hold = null; held.splice(0).forEach(f => f()); await settled(); };
  const isList = (b) => b.action === "getBlankStockCount";
  await open(); await tick("scInStock", false);
  hold = isList; $("scInStock").checked = true; fire($("scInStock"), "change"); await settled(1);
  ok("until the new list is in, the page says so and keeps the old one", /^Loading/.test(note()) && n() === Z.length);
  type(k("last minute"), 9); const asks = sent.filter(isList).length;
  await go();
  ok("a row typed in meanwhile that the new list leaves out isn't dropped, or called gone: it is asked for", box(...k("last minute")).value === "9" && err() === "" && /1 differ/.test(sum()) && sent.filter(isList).length === asks + 1 && sent.at(-1).keys.some(x => x[2] === "last minute"));
  type(k("last minute"), ""); await settled(); await tick("scInStock", false); box(...k("last minute")).focus();
  hold = isList; w._stockCountAgain(); await settled(1); await go();
  ok("the row the keyboard is in stays, with nothing typed in it", d.activeElement === box(...k("last minute")));
  // The same in the year's list, for a size that stops belonging in it: its last entry of the year is voided elsewhere.
  await tick("scInStock", true); box(...k("made into stock")).focus(); const was = d.activeElement;
  d1._raw.exec("UPDATE inventory_movements SET voidedAt = 'x' WHERE size IN ('made into stock', 'voided, used') AND occurredAt > '2026'"); w._stockCountAgain(); await settled();
  ok("…also when the year's list has no place for it any more, which another one does leave", d.activeElement === was && was === box(...k("made into stock")) && !row(...k("voided, used")) && err() === "");
  d1._raw.exec("UPDATE inventory_movements SET voidedAt = NULL WHERE size IN ('made into stock', 'voided, used')"); w._stockCountAgain(); await settled();
  // Two changes of the list one after another: the slower answer to the first is dropped.
  hold = (b) => isList(b) && b.year === 2026; $("scInStock").checked = true; fire($("scInStock"), "change"); await settled(1);
  $("scYear").value = "2027"; fire($("scYear"), "change"); await settled(1); await go();
  ok("the answer to the choice before the last one is dropped", $("scYear").value === "2027" && /in 2027 is listed/.test(note()) && !row(...k("backdated")));
  d.activeElement.blur();
  // Changed while a save is on its way.
  await year(2026); type(k("backdated"), 1);
  hold = (b) => b.action === "countBlankStock"; row(...k("backdated")).querySelector('[data-sc-act="correct"]').click(); await settled(1);
  $("scYear").value = "2027"; fire($("scYear"), "change"); type(k("plain day"), 6);
  ok("during a save: it waits, and says so", /when the save is done/.test(note()) && !!row(...k("made into stock")));
  await go();
  ok("…then the list is the other year's, with the row just saved and the one typed in meanwhile", qty(...k("backdated")) === 1 && box(...k("backdated")).value === "1" && box(...k("plain day")).value === "6" && !row(...k("made into stock")) && /1 differ/.test(sum()) && err() === "");

  console.log("=== A lost answer, a list that can't be read, a size that is gone ===");
  let fail = null; const through = w.fetch;
  w.fetch = async (url, init) => { const b = init && JSON.parse(init.body), f = fail && fail(b); if (f === "never") throw new w.TypeError("Failed to fetch"); const r = await through(url, init); if (f) throw new w.TypeError("Failed to fetch"); return r; };
  fail = (b) => b.action === "countBlankStock"; await correct(...k("plain day")); fail = null;
  ok("the answer to a count was lost, in a size the year wouldn't list: the list shows that it was saved", qty(...k("plain day")) === 6 && box(...k("plain day")).value === "6" && /the system now has the number you counted/.test(err()) && /0 differ/.test(sum()));
  type(k("plain day"), 0); fail = (b) => b.action === "countBlankStock" ? "never" : false; await correct(...k("plain day")); fail = null;
  ok("…and when it wasn't, the count is still there to be sent again", qty(...k("plain day")) === 6 && box(...k("plain day")).value === "0" && /1 differ/.test(sum()));
  fail = (b) => isList(b) ? "never" : false; $("scInStock").checked = false; fire($("scInStock"), "change"); await settled(); fail = null;
  ok("the other list can't be read: the boxes go back to what is listed, and the count is still there", $("scInStock").checked && $("scYear").value === "2027" && !$("scYear").disabled && /couldn't be read again/.test(err()) && box(...k("plain day")).value === "0" && /in 2027 is listed/.test(note()));
  await correct(...k("plain day"));
  // Taken elsewhere: the count is against another number now, and the size is at 0 with nothing this year but that.
  type(k("backdated"), 5); d1._raw.exec("UPDATE inventory_movements SET occurredAt = '2026-12-01T12:00:00.000Z' WHERE size = 'backdated'"); setStock(...k("backdated"), 0);
  w._stockCountAgain(); await settled();
  ok("a counted size that left the list elsewhere stays, and asks to be counted again", /It's 0 now: count this one again/.test(text(...k("backdated"))) && /1 to count again/.test(sum()));
  type(k("backdated"), 5);
  // (w.fetch has been wrapped again above, so a request held back counts once for each.)
  // A choice made while a save is on its way, and the list read after that save fails: what was chosen is read next.
  hold = (b) => b.action === "countBlankStock"; type(k("carried over"), 1); row(...k("carried over")).querySelector('[data-sc-act="correct"]').click(); await settled(2);
  $("scInStock").checked = false; fire($("scInStock"), "change"); let lost = 1; fail = (b) => isList(b) && lost-- > 0 ? "never" : false; await go(); fail = null;
  ok("a choice made during a save holds though the first list after it fails, and the message about that goes", !$("scInStock").checked && n() === Z.length && note() === "" && err() === "");
  await tick("scInStock", true);
  // The session ends with a new list on its way, and nobody signs in again.
  const login = w.adminLogin; w.adminLogin = async () => ""; type(k("carried over"), 2);
  let out = false; const signedIn = w.fetch; w.fetch = async (url, init) => out && JSON.parse(init.body).action === "countBlankStock" ? { ok: false, status: 401, json: async () => ({ status: "error", message: "Unauthorized" }) } : signedIn(url, init);
  hold = isList; $("scInStock").checked = false; fire($("scInStock"), "change"); await settled(3); out = true;
  row(...k("carried over")).querySelector('[data-sc-act="correct"]').click(); await settled(3); await go();
  ok("the session ended with a list on its way: the boxes say what is listed, not Loading, and the count is kept", $("scInStock").checked && /in 2027 is listed/.test(note()) && box(...k("carried over")).value === "2" && /session/i.test(err()));
  w.adminLogin = login; w.fetch = signedIn; w.eval('adminKey = "cookie";'); await correct(...k("carried over"));
  // A change made in a window opened from this one, in a size that isn't listed.
  ok("(a size that isn't listed)", !row(...k("first minute")));
  await act({ action: "countBlankStock", rows: [{ blankId: a, color: "Navy", size: "first minute", counted: 8, onHand: 0 }] });
  w._stockCountMoved("blanks", k("first minute").join("|"), 8, w.eval("stockCountSteps_")); await settled();
  ok("stock put into a size that isn't listed brings it in, with its number", box(...k("first minute")).value === "8");
  // Really gone.
  d1._raw.run("DELETE FROM blank_sizes WHERE blankId = ? AND size = 'backdated'", [a]);
  w._stockCountAgain(); await settled();
  ok("a counted size that was deleted is said to be gone, by name and number, once", /The 5 typed for Alpha tee · Navy · backdated isn't saved: it isn't on file any more/.test(err()) && !row(...k("backdated")));
  const plum = await blank("Plum tee", { Plum: ["S"] }); setStock(plum, "Plum", "S", 1); w._stockCountAgain(); await settled();
  type([plum, "Plum", "S"], "2.5"); d1._raw.run("DELETE FROM blanks WHERE id = ?", [plum]); w._stockCountAgain(); await settled();
  ok("…so is a 2.5 typed in one", /The 2\.5 typed for Plum tee · Plum · S isn't saved/.test(err()));
  w._stockCountAgain(); await settled();
  await close();
  ok("…and then nothing is left unsaved", !$("scTable"));

  console.log("=== Set aside, History, nothing at all ===");
  const cap = await blank("Beta cap", { "Green|White": ["OSFA", "XL"] });   // a | in a color, which also stands between it and the size in a key
  await db.setBlankLink(d1, "club", "p1", "", "OSFA", cap, "Green|White", "OSFA");
  await db.insertOrder(d1, { orderId: "S-0", orgId: "club", customerName: "Pat Example", contact: "", paymentMethod: "Check", placedAt: "2026-11-02T12:00:00Z" }, [{ productId: "p1", name: "Cap", type: "cap", size: "OSFA", qty: 4, unitPrice: 20, lineTotal: 80 }]);
  d1._raw.exec("UPDATE order_items SET blankOrderedAt = '2026-11-03', blankReceivedAt = '2026-11-04' WHERE orderId = 'S-0'");
  await open();
  ok("a size the system has none of, but orders hold pieces of, is listed", /4 set aside/.test(text(cap, "Green|White", "OSFA")) && !row(cap, "Green|White", "XL"));
  row(...k("carried over")).querySelector('[data-sc-act="history"]').click(); await settled();
  ok("History opens from a listed row, under its blank's name", /Stock history — Alpha tee/.test(d.body.textContent));
  [...d.querySelectorAll(".admin-modal")].at(-1).querySelector('button[aria-label="Close"], .modal-close, [data-close]')?.click(); await settled();
  while (d.querySelector(".admin-modal")) { d.querySelector(".admin-modal").remove(); await settled(); }
  d1._raw.exec("DELETE FROM order_items; DELETE FROM inventory_movements; UPDATE blank_sizes SET quantity = 0");
  await open();
  ok("nothing was in stock that year: it says so, and offers everything", /No size was in stock at some point in 2026\./.test($("scTable").textContent) && $("scSearchAll").textContent === "Show all sizes" && !/No blanks on file/.test($("scTable").textContent));
  $("scSearchAll").click(); await settled(); ok("…which it shows", n() === Z.length - 1 + 2);
  await close();
  fail = (b) => isList(b) ? "never" : false; await open(); 
  ok("a first list that can't be read says why, and nothing is called missing", /Failed to fetch/.test($("scTable").textContent) && note() === "" && $("scShowHidden").hidden);
  fail = null; await tick("scInStock", false); ok("…and choosing a list tries again", n() === Z.length + 1); await close();

  console.log("=== The year it opens on, on the shop's clock ===");
  w.eval('setAdminTimeZone_("America/Denver")');   // as signing in does
  const opensOn = async (iso) => { clock.startAt(iso); await open(); const v = [$("scYear").value, ...[...$("scYear").options].map(o => o.value)].join(); await close(); return v; };
  ok("11 pm on December 31: still that year, though it is the next in UTC", await opensOn("2027-01-01T06:00:00Z") === "2026,2026,2025");
  ok("10 pm on January 31: still January, so the year before", await opensOn("2027-02-01T05:00:00Z") === "2026,2027,2026");
  ok("1 am on February 1: this year", await opensOn("2027-02-01T08:00:00Z") === "2027,2027,2026");
  ok("December: this year", await opensOn("2027-12-15T18:00:00Z") === "2027,2027,2026");

  console.log("=== Transfers ===");
  clock.startAt("2027-01-12T18:00:01Z");
  const tr = {};
  for (const [name, q, at, v] of [["Crest", 5], ["Old logo", 0, "2025-04-04T12:00:00.000Z"], ["Mascot", -2], ["Badge", 0, "2026-04-04T12:00:00.000Z"], ["Voided", 0, "2026-04-04T12:00:00.000Z", "x"], ["Unused", 0]]) {
    tr[name] = await db.createTransfer(d1, { name }); d1._raw.run("UPDATE transfers SET quantity = ? WHERE id = ?", [q, tr[name]]);
    if (at) for (const x of [4, -4]) d1._raw.run("INSERT INTO transfer_movements (transferId, qtyDelta, kind, occurredAt, createdAt, voidedAt) VALUES (?, ?, 'adjust', ?, 'x', ?)", [tr[name], x, at, v || null]);
  }
  await open("transfers");
  const shown = () => [...d.querySelectorAll("#scTable tr[data-sc] td:first-child > div:first-child")].map(x => x.textContent).join();
  ok("the same for transfers: on hand, below 0, and used up in the year", shown() === "Badge,Crest,Mascot" && /^This isn't every transfer/.test(note()) && $("scShowHidden").textContent === "Show all transfers" && sent.at(-1).action === "getTransferStockCount");
  search("old"); $("scSearchAll").click(); await settled(); type([tr["Old logo"]], 2); await tick("scInStock", true); search("");
  ok("…one found by searching them all stays listed", shown() === "Badge,Crest,Mascot,Old logo" && box(tr["Old logo"]).value === "2");
  $("scAll").click(); await settled();
  ok("…and is counted, nothing else", d1.q("SELECT name, quantity q FROM transfers WHERE name NOT LIKE 'Sheet%' ORDER BY name").map(t => t.name + t.q).join() === "Badge0,Crest5,Mascot-2,Old logo2,Unused0,Voided0" && !sent.some(x => x.action === "listTransfers"));
  ok("…in order, with the rest when asked", (await act({ action: "getTransferStockCount" })).body.rows.map(t => t.name).join() === (await act({ action: "listTransfers" })).body.transfers.map(t => t.name).join());
  // Past orders took some of two transfers, the first of them not listed: the page tells of both, one after the other.
  await tick("scInStock", true); type([tr.Crest], 3); ok("(a transfer that isn't listed)", !row(tr["Voided"]) && tr.Voided > 0);
  d1._raw.run("UPDATE transfers SET quantity = quantity - 1 WHERE id IN (?, ?)", [tr.Voided, tr.Crest]);
  const mark = w.eval("stockCountSteps_"); for (const id of [tr.Voided, tr.Crest]) w._stockCountMoved("transfers", String(id), -1, mark);
  ok("…leaves the count of the listed one as it was typed, against its new number", box(tr.Crest).value === "3" && /^4$/.test(row(tr.Crest).querySelector(".sc-sys").textContent));
  await settled(); ok("…also once the list is in, with the other one in it", box(tr.Crest).value === "3" && !/again/.test(text(tr.Crest)) && box(tr.Voided).value === "-1" && /1 differ/.test(sum()));
  await close();

  ended = true;
  process.exit(process.exitCode || 0);
})().catch(e => { console.error(e); ok("test801 crashed", false); process.exit(1); });
