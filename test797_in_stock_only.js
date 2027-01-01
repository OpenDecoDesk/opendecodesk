// "In stock only" on Blanks and in the Count stock window: it lists just what has something other than 0 on hand. Hiding
// never counts, changes or forgets anything, and both screens say how much they leave out. Real page, API and database
// (testlib/stock-page.js); every name is invented.
process.env.TZ = "UTC";
const { ok } = require("./testlib/check");
const { budgetShop } = require("./testlib/budget-shop.js");

// A page that waits for an answer nobody gives would end the test early, looking as if it passed.
let ended = false;
process.on("exit", () => { if (!ended) ok("the test ran to its end", false); });

(async () => {
  const S = await budgetShop({ products: 4 }), { d1, db } = S;
  d1._raw.exec("DELETE FROM ready_to_ship; DELETE FROM product_blank_links; DELETE FROM blanks");
  // name, { color: { size: on hand } }
  const blank = async (name, colors, more = {}) => {
    const id = (await db.createBlank(d1, { name, productType: "cap", vendor: "Sample Supply", ...more, colors: Object.entries(colors).map(([color, sizes]) => ({ color, images: [],
      sizes: Object.keys(sizes).map(size => ({ size, purchasePrice: 0, quantity: 0 })) })) })).id;
    for (const [color, sizes] of Object.entries(colors)) for (const [size, n] of Object.entries(sizes))
      d1._raw.run("UPDATE blank_sizes SET quantity = ?, purchasePriceCents = 400 WHERE blankId = ? AND color = ? AND size = ?", [n, id, color, size]);
    return id;
  };
  const tee = await blank("Alpha tee", { Navy: { S: 5, M: 0, L: 2 }, Black: { S: 0, M: 0 } });
  d1._raw.run("UPDATE blanks SET color = 'Black' WHERE id = ?", [tee]);   // a blank from before each held many colors has one of its own
  const empty = await blank("Beta tee", { White: { S: 0, M: 0 } });
  const minus = await blank("Gamma tee", { Red: { M: -3, L: 0 } });
  const held = await blank("Delta tee", { Green: { OSFA: 4 } });
  const old = await blank("Epsilon tee", { Grey: { M: 6, L: 0 } });
  await db.setBlankArchived(d1, old, true);
  // All four of Delta's pieces are set aside for an order whose blanks came in.
  await db.setBlankLink(d1, "club", "p1", "", "OSFA", held, "Green", "OSFA");
  await db.insertOrder(d1, { orderId: "S-0", orgId: "club", customerName: "Pat Example", contact: "", paymentMethod: "Check", placedAt: "2026-11-02T12:00:00Z" },
    [{ productId: "p1", name: "Cap", type: "cap", size: "OSFA", qty: 4, unitPrice: 20, lineTotal: 80 }]);
  d1._raw.exec("UPDATE order_items SET blankOrderedAt = '2026-11-03', blankReceivedAt = '2026-11-04' WHERE orderId = 'S-0'");
  const qty = (id, color, size) => d1.q("SELECT quantity q FROM blank_sizes WHERE blankId = ? AND color = ? AND size = ?", id, color, size)[0].q;
  const moves = () => d1.q("SELECT blankId, color, size, qtyDelta q FROM inventory_movements WHERE kind = 'adjust' ORDER BY id");

  const act = async (b) => S.admin({ org: "club", ...b }, { warm: true });

  const { w, d, wait, sent } = await require("./testlib/stock-page")(S);
  const $ = (id) => d.getElementById(id);
  const fire = (el, type) => el.dispatchEvent(new w.Event(type, { bubbles: true }));
  const tick = (id, on) => { $(id).checked = on; fire($(id), "change"); };
  const search = (id, text) => { $(id).value = text; fire($(id), "input"); };

  console.log("=== Blanks ===");
  await w.renderAdminBlanks($("app"));
  await wait(() => d.querySelector("[data-blank-row]"));
  const listed = () => [...d.querySelectorAll("[data-blank-row]")].map(tr => Number(tr.dataset.blankRow)).sort((a, b) => a - b).join();
  const ids = (...list) => list.sort((a, b) => a - b).join();
  const cells = (id) => [...d.querySelectorAll(`[data-blank-row="${id}"] .blank-size-cell`)].map(c => c.textContent.split(" · $")[0].split(" · —")[0].trim()).join(", ");
  const colors = (id) => [...d.querySelectorAll(`[data-blank-row="${id}"] td:nth-child(4) strong`)].map(c => c.textContent).join();
  const panel = () => $("blanksPanel").textContent.replace(/\s+/g, " "), note = () => $("blankHidden").textContent;
  const before = $("blanksPanel").innerHTML;
  ok("it is off at first: every size, color and blank in use is listed, and nothing is said", $("blankInStock").checked === false && listed() === ids(tee, empty, minus, held) &&
    /^S: 5.*M: 0/.test(cells(tee)) && colors(tee) === "Navy,Black" && note() === "" && $("blankShowHidden").hidden && /Total held inventory value: \$32\.00/.test(panel()) && !/below 0/.test(panel()));
  ok("the box is named by its label, and the note is a status a screen reader says", $("blankInStock").labels[0].textContent.trim() === "In stock only" && $("blankHidden").getAttribute("role") === "status");
  tick("blankInStock", true);
  ok("ticked: sizes with 0 are gone, then a color with none left, then a blank with none left", listed() === ids(tee, minus, held) && cells(tee).replace(/ · avg.*?(?=,|$)/g, "") === "S: 5, L: 2" && colors(tee) === "Navy");
  ok("a size below 0 is listed, and marked", /M: -3 · below 0/.test(cells(minus)) && !/L: 0/.test(cells(minus)));
  ok("a size whose pieces are all set aside is listed: they are still on the shelf", /OSFA: 4 · 4 set aside/.test(cells(held)));
  ok("it says what is hidden: 6 sizes, with 2 whole colors and 1 whole blank among them", /Hidden, with 0 on hand: 6 sizes, leaving out 2 whole colors and 1 whole blank\./.test(note()));
  ok("…that 1 size is below 0", /1 size is below 0/.test(note()));
  ok("…and that an archived blank holds 6 pieces that are not listed or in the total", /Not listed or in the totals: 1 archived blank with 6 pieces on hand\. Tick Show archived to see it\./.test(note()));
  ok("the value is the same as without it, and with archived stock left out isn't called the total", /Held value \(archived blanks not included\): \$32\.00 \(8 units\)/.test(panel()) && !/Total held/.test(panel()));
  tick("blankShowArchived", true);
  ok("with Show archived as well, the archived stock is listed and the total is the total again", listed() === ids(tee, minus, held, old) && /Total held inventory value: \$56\.00 \(14 units\)/.test(panel()) && !/archived/.test(note()));
  tick("blankShowArchived", false);

  search("blankSearch", "black");
  ok("searching a color that is out of stock finds nothing, and says sizes are hidden", listed() === "" && /Nothing in stock matches/.test(panel()) && /Hidden/.test(note()) && !$("blankShowHidden").hidden);
  search("blankSearch", "navy");
  ok("searching one in stock finds its blank, counting only that search's hidden sizes", listed() === ids(tee) && /Hidden, with 0 on hand: 3 sizes, leaving out 1 whole color\./.test(note()) && /Matching blanks' held value: \$28\.00/.test(panel()));
  search("blankSearch", "<img src=x onerror=alert(1)>");
  ok("what is typed never becomes part of the page", !$("blanksPanel").querySelector("img") && /Nothing in stock matches/.test(panel()));
  search("blankSearch", "");
  d1._raw.exec(`UPDATE blank_sizes SET reorderPoint = 3 WHERE blankId = ${tee} AND color = 'Navy' AND size = 'M'; UPDATE blank_sizes SET reorderPoint = 9 WHERE blankId = ${held}`);
  await w.refreshBlanks_($("app"));
  $("blankGroup").value = "low"; fire($("blankGroup"), "change");
  ok("with Below reorder point: a blank low on a size still listed, not one low only on a hidden size", listed() === ids(held));
  tick("blankInStock", false);
  ok("…which is there without it", listed() === ids(tee, held));
  $("blankGroup").value = ""; fire($("blankGroup"), "change");
  tick("blankInStock", true);

  w.blankEdit(tee);
  await wait(() => d.querySelector(".admin-modal [data-sf=size]"));
  ok("Edit opens the whole blank, hidden sizes too, so saving it loses none", d.querySelectorAll(".admin-modal [data-sf=size]").length === 5);
  d.querySelector(".admin-modal").remove();
  await w.renderAdminBlanks($("app"));
  await wait(() => d.querySelector("[data-blank-row]"));
  ok("coming back to Blanks keeps it on, like the search and Show archived", $("blankInStock").checked && listed() === ids(tee, minus, held) && /Hidden/.test(note()));
  $("blankShowHidden").click();
  ok("Show hidden sizes turns it off, lists everything and puts the keyboard on the box", !$("blankInStock").checked && listed() === ids(tee, empty, minus, held) && note() === "" && $("blankShowHidden").hidden && d.activeElement === $("blankInStock"));
  d1._raw.exec("UPDATE blank_sizes SET reorderPoint = NULL");
  await w.refreshBlanks_($("app"));
  ok("…exactly as it was before", $("blanksPanel").innerHTML.replace(/ class="row-flash"/g, "") === before);

  console.log("=== Count stock: blanks ===");
  const row = (id, color, size) => [...d.querySelectorAll("#scTable tr[data-sc]")].find(t => t.dataset.sc === [id, color, size].join("|"));
  const box = (...k) => row(...k).querySelector(".sc-count");
  const type = (k, v) => { box(...k).value = String(v); fire(box(...k), "input"); };
  const rows = () => d.querySelectorAll("#scTable tr[data-sc]").length, hid = () => $("scHidden").textContent, sum = () => $("scSum").textContent;
  const loads = () => sent.filter(x => x.action === "getBlanks" || x.action === "listTransfers").length;
  const reload = async (f) => { const n = loads(); await f(); await wait(() => loads() > n); await new Promise(r => setTimeout(r, 60)); };
  const counts = () => sent.filter(x => x.action === "countBlankStock").flatMap(x => x.rows);
  const open = async () => { w.showStockCount_("blanks", () => {}); await wait(rows); };
  tick("blankInStock", true);
  await open();
  ok("it is off when the window opens, whatever Blanks has: all 12 sizes, archived blanks' too", !$("scInStock").checked && rows() === 12 && hid() === "" && /^12 sizes · 0 differ/.test(sum()));
  ok("the box has its name, and the note is a status", $("scInStock").labels[0].textContent.trim() === "In stock only" && $("scHidden").getAttribute("role") === "status");
  tick("scInStock", true);
  ok("ticked: the 5 sizes with something on hand, and no heading for a blank with none", rows() === 5 && !/Beta tee/.test($("scTable").textContent) && !row(tee, "Navy", "M") && !!row(tee, "Navy", "S") && !!row(old, "Grey", "M"));
  ok("…with the one below 0, marked, and the one that is all set aside", /Below 0: count it/.test(row(minus, "Red", "M").textContent) && /4 set aside/.test(row(held, "Green", "OSFA").textContent));
  ok("it says 7 are hidden and not counted, that stock recorded as 0 is among them, and that one is below 0", /^7 sizes with 0 in the system are hidden and not counted\. Pieces on the shelf that are recorded as 0 won't show here/.test(hid()) && /1 size is below 0/.test(hid()) && /^12 sizes \(7 hidden\)/.test(sum()));

  type([tee, "Navy", "S"], 0);
  ok("typing 0 leaves the row where it is, in the same box", rows() === 5 && /−5/.test(row(tee, "Navy", "S").querySelector(".sc-diff").textContent));
  search("scSearch", "navy"); search("scSearch", "");
  ok("…also after the list is drawn again", box(tee, "Navy", "S").value === "0");
  tick("scInStock", false);
  ok("turned off, what was typed is still there", rows() === 12 && box(tee, "Navy", "S").value === "0" && /1 differ/.test(sum()));
  type([tee, "Navy", "M"], 2); type([empty, "White", "S"], 0); type([tee, "Black", "S"], "2.5");
  tick("scInStock", true);
  ok("turned on, a size at 0 that was counted stays, whether 2 or 0 was typed, and so does one with a slip to fix", box(tee, "Navy", "M").value === "2" && !!row(empty, "White", "S") && /whole number/.test(row(tee, "Black", "S").textContent) && box(tee, "Black", "S").value === "2.5" && rows() === 8 && /^4 sizes/.test(hid()));
  type([tee, "Navy", "M"], "");
  search("scSearch", "navy");
  ok("a box emptied to type again isn't hidden by the next redraw", !!row(tee, "Navy", "M"));
  ok("with a search, it says how many that search has hidden", /^In stock only hides nothing in this search\./.test(hid()) && $("scShowHidden").hidden && /\(4 hidden\)/.test(sum()));
  ok("…and doesn't mention the one below 0, which that search doesn't list", !/below 0/.test(hid()));
  search("scSearch", "black");
  ok("…one size", /^1 size in this search with 0 in the system is hidden/.test(hid()) && rows() === 1);
  search("scSearch", "");
  type([tee, "Navy", "M"], 2);
  tick("scDiffOnly", true);
  ok("with Only rows with a difference: both rows that differ, the one at 0 too", rows() === 2 && !!row(tee, "Navy", "M") && !!row(tee, "Navy", "S"));
  tick("scDiffOnly", false);

  // A redraw the person didn't ask for, while the box has the keyboard and the size went to 0 elsewhere.
  box(tee, "Navy", "L").focus();
  await act({ action: "writeOffBlanks", blankId: tee, color: "Navy", size: "L", qty: 2, note: "Lost", reason: "lost" });
  ok("nothing has been recorded by any of this", counts().length === 0 && moves().length === 0);
  await reload(async () => row(tee, "Navy", "S").querySelector('[data-sc-act="correct"]').click());
  ok("Correct count records the 0, and the row stays to be seen though there are 0 now", qty(tee, "Navy", "S") === 0 && !!row(tee, "Navy", "S") && box(tee, "Navy", "S").value === "0");
  ok("a size that went to 0 elsewhere stays too, with the keyboard still in its box", row(tee, "Navy", "L").children[1].textContent === "0" && d.activeElement === box(tee, "Navy", "L"));
  ok("the other count is still there, and still not recorded", box(tee, "Navy", "M").value === "2" && qty(tee, "Navy", "M") === 0 && moves().length === 1);
  type([minus, "Red", "M"], 1);
  let asked = "";
  const { autoConfirm } = require("./testlib/confirm.js");
  autoConfirm(w, (m) => { asked = m; return true; });
  const hiddenNow = Number(/\((\d+) hidden\)/.exec(sum())[1]);
  await reload(async () => $("scAll").click());
  ok("Correct all says how many are hidden and stay at 0", new RegExp(`${hiddenNow} sizes hidden by In stock only aren't counted and stay at 0`).test(asked));
  ok("…and sends just the counts that differ: no hidden size, none that wasn't typed in", counts().map(r => [r.blankId, r.color, r.size, r.onHand, r.counted].join("|")).join() ===
    [[tee, "Navy", "S", 5, 0], [tee, "Navy", "M", 0, 2], [minus, "Red", "M", -3, 1]].map(r => r.join("|")).join());
  ok("…so the size below 0 is put right, and only those three ever changed", qty(minus, "Red", "M") === 1 && qty(tee, "Navy", "M") === 2 && moves().map(m => m.q).join() === "-5,2,4" && qty(empty, "White", "S") === 0 && qty(held, "Green", "OSFA") === 4);

  // Stock that came in while the option was on, then counted away again.
  await act({ action: "countBlankStock", rows: [{ blankId: empty, color: "White", size: "M", counted: 3, onHand: 0 }] });
  type([minus, "Red", "M"], 2);
  await reload(async () => row(minus, "Red", "M").querySelector('[data-sc-act="correct"]').click());
  ok("a size that came into stock meanwhile is listed", !!row(empty, "White", "M") && box(empty, "White", "M").value === "3");
  type([empty, "White", "M"], 0);
  await reload(async () => row(empty, "White", "M").querySelector('[data-sc-act="correct"]').click());
  await act({ action: "countBlankStock", rows: [{ blankId: tee, color: "Black", size: "M", counted: 1, onHand: 0 }] });
  type([minus, "Red", "M"], 1);
  await reload(async () => row(minus, "Red", "M").querySelector('[data-sc-act="correct"]').click());
  await act({ action: "writeOffBlanks", blankId: tee, color: "Black", size: "M", qty: 1, note: "Lost", reason: "lost" });
  type([minus, "Red", "M"], 2);
  await reload(async () => row(minus, "Red", "M").querySelector('[data-sc-act="correct"]').click());
  ok("…and stays when it goes back to 0, counted here or taken elsewhere", qty(empty, "White", "M") === 0 && !!row(empty, "White", "M") && qty(tee, "Black", "M") === 0 && !!row(tee, "Black", "M"));

  tick("scInStock", false); tick("scInStock", true);
  ok("ticked again, the size now at 0 is hidden and the ones found are listed", !row(tee, "Navy", "S") && !!row(tee, "Navy", "M"));
  type([held, "Green", "OSFA"], 3);
  $("scShowHidden").click();
  ok("Show hidden sizes lists all 12 again, keeps what was typed and puts the keyboard on the box", rows() === 12 && !$("scInStock").checked && box(held, "Green", "OSFA").value === "3" && hid() === "" && d.activeElement === $("scInStock"));
  // A count whose stock changed meanwhile asks to be counted again. Its stock went to 0, and it must not be hidden.
  tick("scInStock", true);
  await act({ action: "writeOffBlanks", blankId: held, color: "Green", size: "OSFA", qty: 4, note: "Lost", reason: "lost" });
  type([minus, "Red", "M"], 3);
  await reload(async () => row(minus, "Red", "M").querySelector('[data-sc-act="correct"]').click());
  tick("scInStock", false); tick("scInStock", true);
  ok("a count overtaken by other changes, at 0 now, stays listed and asks to be counted again", !!row(held, "Green", "OSFA") && /It's 0 now: count this one again/.test(row(held, "Green", "OSFA").textContent));
  type([held, "Green", "OSFA"], 0);
  $("scClose").click();

  d1._raw.exec("UPDATE blank_sizes SET quantity = 0");
  await act({ action: "countBlankStock", rows: [{ blankId: tee, color: "Navy", size: "S", counted: 1, onHand: 0 }] });
  await act({ action: "countBlankStock", rows: [{ blankId: tee, color: "Navy", size: "S", counted: 0, onHand: 1 }] });   // through the API, so the page's copy is renewed
  await wait(() => !d.querySelector(".admin-modal"));
  await open();
  tick("scInStock", true);
  ok("nothing in stock at all: it says so, with how many are hidden and the way back", /Nothing in stock matches/.test($("scTable").textContent) && /^12 sizes/.test(hid()) && !$("scShowHidden").hidden);
  $("scClose").click();
  await wait(() => !d.querySelector(".admin-modal"));
  await w.refreshBlanks_($("app"));
  tick("blankInStock", true);
  ok("…and Blanks says so too", /No blanks are in stock/.test(panel()) && !$("blankShowHidden").hidden);

  console.log("=== Count stock: transfers ===");
  const others = d1.q("SELECT COUNT(*) n FROM transfers WHERE quantity <> 0")[0].n, none = d1.q("SELECT COUNT(*) n FROM transfers WHERE quantity = 0")[0].n;
  const tr = {};
  for (const [name, n] of [["Crest", 5], ["Old logo", 0], ["Mascot", -2]]) { tr[name] = await db.createTransfer(d1, { name }); d1._raw.run("UPDATE transfers SET quantity = ? WHERE id = ?", [n, tr[name]]); }
  w.showStockCount_("transfers", () => {});
  await wait(rows);
  tick("scInStock", true);
  ok("the same for transfers: 0 hidden, below 0 marked", rows() === others + 2 && new RegExp(`^${none + 1} transfers? with 0 in the system`).test(hid()) && /Below 0/.test($("scTable").textContent) && !/Old logo/.test($("scTable").textContent) && $("scShowHidden").textContent === "Show hidden transfers");

  $("scClose").click();
  await wait(() => !d.querySelector(".admin-modal"));

  console.log("=== The notes and totals in odd cases ===");
  d1._raw.exec("DELETE FROM order_items; DELETE FROM blanks");
  const short = await blank("Zeta tee", { Navy: { XL: 3, S: -1 }, Teal: { OSFA: 0 } });
  const legacy = await blank("Eta tee", { "": { S: 7 } });
  d1._raw.run("UPDATE blanks SET color = 'Crimson' WHERE id = ?", [legacy]);
  const gone = await blank("Theta tee", { Lime: { S: 5, M: -5 } });
  await db.setBlankArchived(d1, gone, true);
  await db.setBlankLink(d1, "club", "p1", "", "OSFA", short, "Teal", "OSFA");
  await db.insertOrder(d1, { orderId: "S-1", orgId: "club", customerName: "Pat Example", contact: "", paymentMethod: "Check", placedAt: "2026-11-02T12:00:00Z" },
    [{ productId: "p1", name: "Cap", type: "cap", size: "OSFA", qty: 4, unitPrice: 20, lineTotal: 80 }]);
  d1._raw.exec("UPDATE order_items SET blankOrderedAt = '2026-11-03', blankReceivedAt = '2026-11-04' WHERE orderId = 'S-1'");
  await act({ action: "countBlankStock", rows: [{ blankId: short, color: "Navy", size: "XL", counted: 4, onHand: 3 }] });   // through the API: the page's copy is renewed
  await act({ action: "countBlankStock", rows: [{ blankId: short, color: "Navy", size: "XL", counted: 3, onHand: 4 }] });
  tick("blankInStock", false);
  await w.refreshBlanks_($("app"));
  const line = (id) => d.querySelector(`[data-blank-row="${id}"] td:nth-child(4) > div:last-child`).textContent, full = line(short);
  tick("blankInStock", true);
  ok("pieces set aside that the system doesn't have: the blank's own total still has them, and the note says so", /2 units · 4 set aside/.test(full) && line(short) === full && /4 pieces set aside for orders are of hidden sizes, though none are on hand/.test(note()));
  ok("an archived blank's size below 0 is said, not taken off its pieces", /1 archived blank with 5 pieces on hand and 1 size below 0/.test(note()));
  search("blankSearch", "crimson");
  ok("a blank with a color of its own, from before blanks held many, is found by it", listed() === ids(legacy) && /^In stock only hides nothing\./.test(note()));
  search("blankSearch", "teal");
  ok("a blank with stock found only by a hidden color: the note says it is left out too, and nothing of a size it doesn't list", listed() === "" && /1 blank with stock is left out as well/.test(note()) && !/below 0, which/.test(note()));
  search("blankSearch", "");
  await open();
  tick("scInStock", true);
  ok("Count stock says a hidden size has pieces set aside", /1 of them has pieces set aside for orders, though the system has none/.test(hid()));
  tick("scDiffOnly", true);
  ok("with both boxes ticked and nothing typed, nothing is listed", rows() === 0);
  $("scShowHidden").click();
  ok("…and Show hidden sizes really shows them", rows() === 6 && !$("scDiffOnly").checked);

  // The save works, and the reload after it doesn't.
  type([short, "Teal", "OSFA"], 2);
  tick("scInStock", true);
  const realFetch = w.fetch;
  let lost = 0;
  w.fetch = async (url, init) => init && /"getBlanks"/.test(init.body) ? (lost++, { ok: false, status: 500, json: async () => ({ status: "error", message: "The database is busy" }) }) : realFetch(url, init);
  row(short, "Teal", "OSFA").querySelector('[data-sc-act="correct"]').click();
  await wait(() => lost && /database is busy/.test($("scTable").textContent));
  w.fetch = realFetch;
  search("scSearch", "teal");
  ok("a count saved just before the list couldn't be read again stays listed", qty(short, "Teal", "OSFA") === 2 && !!row(short, "Teal", "OSFA") && !/hidden and not counted/.test(hid()));
  $("scClose").click();
  await wait(() => !d.querySelector(".admin-modal"));

  w.fetch = async (url, init) => init && /"getBlanks"/.test(init.body) ? { ok: false, status: 500, json: async () => ({ status: "error", message: "The database is busy" }) } : realFetch(url, init);
  w.showStockCount_("blanks", () => {});
  await wait(() => /database is busy/.test($("scTable").textContent));
  tick("scInStock", true);
  ok("ticked when the list couldn't be read: the reason stays, not \"No blanks on file\"", /database is busy/.test($("scTable").textContent));
  w.fetch = realFetch;

  ended = true;
  process.exit(process.exitCode || 0);
})().catch(e => { console.error(e); ok("test797 crashed", false); process.exit(1); });
